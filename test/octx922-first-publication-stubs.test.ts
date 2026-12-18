import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFileList,
  LAUNCHER_BIN_PATH,
  LAUNCHER_NOTICE,
  pack,
  readStub,
  STUB_DIRECTORIES,
  type Stub,
} from "../scripts/pack-first-publication-stubs.mjs";
import { PLATFORMS } from "../scripts/pair-receipt.mjs";

/**
 * Fleet finding 9: pack() runs a real host `npm pack`, which inherits the
 * environment, and nothing in this file names npm, so a string sweep misses
 * it. Point the child npm at a cache under tmpdir rather than ~/.npm, and put
 * the environment back afterwards.
 */
const npmCache = mkdtempSync(join(tmpdir(), "octx922-npm-cache-"));
const priorNpmCache = process.env.npm_config_cache;
const priorNotifier = process.env.npm_config_update_notifier;
process.env.npm_config_cache = npmCache;
process.env.npm_config_update_notifier = "false";
afterAll(async () => {
  if (priorNpmCache === undefined) delete process.env.npm_config_cache;
  else process.env.npm_config_cache = priorNpmCache;
  if (priorNotifier === undefined) delete process.env.npm_config_update_notifier;
  else process.env.npm_config_update_notifier = priorNotifier;
  await rm(npmCache, { recursive: true, force: true });
});

/**
 * OCTX-922, from the Opus security review of opum-ai/opum-tasks#28 (F2) and the
 * shape of the opum-context release set (DEC-325 (a2)): the packer must refuse
 * a stub that carries a lifecycle `scripts` hook, dependencies or a file the
 * reservation does not name, so the hash it prints describes the reviewed bytes
 * and nothing else. The control cases below go RED on purpose; the committed
 * stubs must stay GREEN.
 */

const ROOT = join(import.meta.dir, "..");
const STUBS_ROOT = join(ROOT, "release", "first-publication", "stubs");

/** Writes one fixture stub root and returns it. */
async function fixtureRoot(directory: string, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opum-context-stub-fixture-"));
  await mkdir(join(root, directory), { recursive: true });
  for (const [name, contents] of Object.entries(files)) await writeFile(join(root, directory, name), contents);
  return root;
}

const PLATFORM_MANIFEST = JSON.stringify({
  name: "@opum-ai/context-linux-x64",
  version: "0.0.0",
});

test("STUB_DIRECTORIES is the seven DEC-325 (a2) names, platforms first, launcher last", () => {
  expect(STUB_DIRECTORIES).toEqual([...PLATFORMS.map((platform) => `context-${platform}`), "context"]);
  expect([...PLATFORMS].sort()).toEqual([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "win32-arm64",
    "win32-x64",
  ]);
  expect(STUB_DIRECTORIES).toHaveLength(7);
});

test("the committed stubs pass the reservation checks and pack to exactly their expected files", async () => {
  const destination = await mkdtemp(join(tmpdir(), "opum-context-stub-green-"));
  try {
    for (const directory of STUB_DIRECTORIES) {
      const stub = await readStub(directory);
      const packed = await pack(stub, destination);
      expect([...packed.files].sort()).toEqual([...stub.expectedFiles].sort());
      expect(packed.integrity.startsWith("sha512-")).toBe(true);
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 180_000);

test("the launcher stub bin prints the DEC-325 not-released line and exits 1", () => {
  const bin = join(STUBS_ROOT, "context", LAUNCHER_BIN_PATH);
  const result = Bun.spawnSync(["node", bin], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString("utf8")).toBe("");
  expect(result.stderr.toString("utf8")).toBe(`${LAUNCHER_NOTICE}\n`);
  expect(LAUNCHER_NOTICE).toBe("not released yet; install @opum-ai/lore");
});

test("a stub declaring a lifecycle script is refused before anything is packed", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/context-linux-x64",
      version: "0.0.0",
      scripts: { postinstall: "echo not-a-stub" },
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(readStub("context-linux-x64", { stubRoot: root })).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty scripts object is refused too: the key itself is the defect", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": JSON.stringify({
      name: "@opum-ai/context-linux-x64",
      version: "0.0.0",
      scripts: {},
    }),
    "README.md": "# fixture\n",
  });
  try {
    await expect(readStub("context-linux-x64", { stubRoot: root })).rejects.toThrow(/scripts must be absent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a launcher declaring dependencies or optionalDependencies is refused", async () => {
  for (const field of ["dependencies", "optionalDependencies"] as const) {
    const root = await fixtureRoot("context", {
      "package.json": JSON.stringify({
        name: "@opum-ai/context",
        version: "0.0.0",
        [field]: { "@opum-ai/lore": "1.0.0" },
      }),
      "README.md": "# fixture\n",
    });
    try {
      await expect(readStub("context", { stubRoot: root })).rejects.toThrow(new RegExp(`${field} must be absent`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a stub carrying an extra file is refused when it is packed", async () => {
  const root = await fixtureRoot("context-linux-x64", {
    "package.json": PLATFORM_MANIFEST,
    "README.md": "# fixture\n",
    "extra.txt": "must not ship\n",
  });
  const destination = await mkdtemp(join(tmpdir(), "opum-context-stub-red-"));
  try {
    const stub = await readStub("context-linux-x64", { stubRoot: root });
    await expect(pack(stub, destination)).rejects.toThrow(/expected exactly/);
  } finally {
    await rm(destination, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("the file-list assertion names the file it did not expect", () => {
  const stub: Stub = {
    directory: "context-linux-x64",
    path: "/fixture",
    name: "@opum-ai/context-linux-x64",
    version: "0.0.0",
    notice: "not released yet",
    expectedFiles: ["README.md", "package.json"],
  };
  expect(() => assertFileList(stub, ["README.md", "package.json", "extra.txt"])).toThrow(/extra\.txt/);
});

/**
 * OCTX-925 (the opum-context counterpart of opum-tasks OTSK-675; verdict-tasks90-326f5aa
 * B1/B2 and N1-N6): pin the stub packer's process-spawn and module-loading surface. The
 * packer prints the operator's publish commands; it spawns only two npm execFile calls:
 * `npm pack` in pack() and `npm --version` in readNpmVersion(). A future edit that adds a
 * publish or another shell-out must fail here, not pass silently.
 *
 * Comments are stripped before scanning, so prose about spawning -- the "PRINTER, not a
 * spawn" note and the printed operator commands -- is not itself a spawn. The block-comment
 * strip is anchored to line starts: an unanchored strip eats from a `/*` inside a string
 * through the next block-comment closer and hides real code (OTSK-672 B1).
 */
const packerRepo = join(import.meta.dir, "..");
const PACKER = join(packerRepo, "scripts", "pack-first-publication-stubs.mjs");

const executableSource = (source: string) => source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const EXPECTED_IMPORTS = [
  'import { execFile as execFileCallback } from "node:child_process";',
  'import { createHash } from "node:crypto";',
  'import { existsSync } from "node:fs";',
  'import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";',
  'import { tmpdir } from "node:os";',
  'import { basename, dirname, join, resolve } from "node:path";',
  'import { fileURLToPath } from "node:url";',
  'import { promisify } from "node:util";',
  'import { isMain } from "./is-main.mjs";',
  'import { PLATFORMS, REGISTRY_PINS, LAUNCHER as RELEASE_LAUNCHER } from "./pair-receipt.mjs";',
];

const EXPECTED_BUILTIN_SOURCES = new Set([
  '"node:child_process"',
  '"node:crypto"',
  '"node:fs"',
  '"node:fs/promises"',
  '"node:os"',
  '"node:path"',
  '"node:url"',
  '"node:util"',
]);

/** The named imports each local module may contribute. Both modules exist; pair-receipt's
 * spawn-capable exports (fetchPairReceipt, viewVersion, resolveTagCommit, ...) must never
 * enter this packer. */
const EXPECTED_LOCAL_IMPORTS: Record<string, string[]> = {
  '"./is-main.mjs"': ["isMain"],
  '"./pair-receipt.mjs"': ["PLATFORMS", "REGISTRY_PINS", "LAUNCHER as RELEASE_LAUNCHER"],
};

const IMPORT_LINE = /^import\s+\{([^}]*)\}\s+from\s+(\S+);$/;
const CHILD_PROCESS_IMPORT = /import\s*\{\s*execFile as execFileCallback\s*\}\s*from\s*"node:child_process";/;
const PROMISIFIED_EXECFILE = /const\s+execFile\s*=\s*promisify\(\s*execFileCallback\s*\);/;
const ALLOWED_PACK_CALL =
  /execFile\(\s*"npm",\s*\[\s*"pack",\s*"--pack-destination",\s*destination,\s*"--ignore-scripts",\s*"--json",?\s*\]\s*,\s*\{\s*cwd:\s*stub\.path,\s*maxBuffer:\s*8\s*\*\s*1024\s*\*\s*1024,\s*shell:\s*process\.platform\s*===\s*"win32",?\s*\}\s*\)/;
const ALLOWED_VERSION_CALL =
  /execFile\(\s*"npm",\s*\[\s*"--version",?\s*\]\s*,\s*\{\s*shell:\s*process\.platform\s*===\s*"win32",?\s*\}\s*\)/;
const SHELL_OPTION = /shell:\s*process\.platform === "win32"/g;
const PUBLISH_ARGS_DEFINITION =
  /export function publishArgs\(tarball\) \{\s*return \["publish", tarball, "--access", "public", "--tag", "latest", \.\.\.REGISTRY_PINS\];\s*\}/;
const PUBLISH_ARGS_CALL = /npmCommand\(publishArgs\(entry\.tarball\)\)/;
const PUBLISH_LITERAL = /(?:"publish"|'publish'|`publish`)/g;
// The negative lookbehind for `.` keeps a future RegExp.prototype.exec call from failing
// the pin while still flagging a bare or imported exec (verdict-tasks90 N5).
const FORBIDDEN_SPAWN = /\b(?:spawn|spawnSync|execSync|execFileSync|fork)\b|(?<!\.)\bexec\b/g;
const FORBIDDEN_LOADERS: Array<[string, RegExp]> = [
  ["dynamic import()", /\bimport\s*\(/],
  ["require()", /\brequire\b/],
  ["createRequire", /\bcreateRequire\b/],
  ["process.getBuiltinModule", /\bgetBuiltinModule\b/],
  ["Bun", /\bBun\b/],
];

/**
 * Every problem with one packer source; an empty list means the spawn set is the pinned
 * one. Each assertion is named separately so a mutant of the check reddens only the cases
 * it owns.
 */
function spawnPinProblems(source: string): string[] {
  const code = executableSource(source);
  const count = (pattern: RegExp) => code.match(pattern)?.length ?? 0;
  const problems: string[] = [];

  // B1: one child_process reference, the exact import, and pinned identifier counts so the
  // promisified callback binding (`execFileCallback(...)`), `.call`/`.apply` or an alias
  // cannot slip past a bare call count.
  const childProcessRefs = count(/\bchild_process\b/g);
  if (childProcessRefs !== 1) problems.push(`expected exactly one child_process reference, found ${childProcessRefs}`);
  if (!CHILD_PROCESS_IMPORT.test(code))
    problems.push(
      'the only child_process import must be `import { execFile as execFileCallback } from "node:child_process"`',
    );

  // B2: the exact static import statements, the full import-source set, and the exact named
  // imports from each local module (a local module that spawns on its own can otherwise be
  // imported and called without adding a module reference here).
  const importLines = code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^import\b/.test(line) && !/^import\s*\./.test(line));
  if (importLines.length !== EXPECTED_IMPORTS.length)
    problems.push(`expected exactly ${EXPECTED_IMPORTS.length} static import statements, found ${importLines.length}`);
  for (const expected of EXPECTED_IMPORTS)
    if (!importLines.includes(expected)) problems.push(`missing expected import statement: ${expected}`);
  for (const line of importLines) {
    if (!EXPECTED_IMPORTS.includes(line)) problems.push(`unexpected import statement: ${line}`);
    const match = IMPORT_LINE.exec(line);
    if (!match) {
      problems.push(`every import must be a single-line named import from a quoted specifier: ${line}`);
      continue;
    }
    const clause = match[1] ?? "";
    const specifier = match[2] ?? "";
    const names = clause
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    if (specifier.startsWith('"./') || specifier.startsWith("'./")) {
      const expectedNames = EXPECTED_LOCAL_IMPORTS[specifier];
      if (!expectedNames) problems.push(`unexpected local import source: ${specifier}`);
      else if (JSON.stringify(names) !== JSON.stringify(expectedNames))
        problems.push(`${specifier} must import exactly ${expectedNames.join(", ")}; found ${names.join(", ")}`);
    } else if (!EXPECTED_BUILTIN_SOURCES.has(specifier)) {
      problems.push(`unexpected import source: ${specifier}`);
    }
  }

  const execFileCallbackRefs = count(/\bexecFileCallback\b/g);
  if (execFileCallbackRefs !== 2)
    problems.push(
      `expected execFileCallback to appear exactly 2 times (import alias and promisify target), found ${execFileCallbackRefs}`,
    );
  if (count(/\bpromisify\s*\(/g) !== 1 || !PROMISIFIED_EXECFILE.test(code))
    problems.push("expected exactly one promisify(execFileCallback), bound into execFile");
  const execFileRefs = count(/\bexecFile\b/g);
  if (execFileRefs !== 4)
    problems.push(
      `expected execFile to appear exactly 4 times (import alias, promisify binding and 2 calls), found ${execFileRefs}`,
    );
  const execFileCalls = count(/\bexecFile\s*\(/g);
  if (execFileCalls !== 2) problems.push(`expected exactly 2 execFile calls, found ${execFileCalls}`);
  if (!ALLOWED_PACK_CALL.test(code))
    problems.push(
      'the npm pack call must be execFile("npm", ["pack", "--pack-destination", destination, "--ignore-scripts", "--json"], { cwd: stub.path, maxBuffer: 8 * 1024 * 1024, shell: process.platform === "win32" })',
    );
  if (!ALLOWED_VERSION_CALL.test(code))
    problems.push(
      'the npm version call must be execFile("npm", ["--version"], { shell: process.platform === "win32" })',
    );

  // N1: shell and the options object. Only the two exact win32 options are allowed; a
  // shorthand, a computed or quoted key, or a spread fails the call shapes and this count.
  const shellRefs = count(/\bshell\b/g);
  if (shellRefs !== 2)
    problems.push(
      `expected exactly 2 shell occurrences (the two process.platform === "win32" options), found ${shellRefs}`,
    );
  const shellForms = code.match(SHELL_OPTION)?.length ?? 0;
  if (shellForms !== 2)
    problems.push(
      `every shell occurrence must be the exact option shell: process.platform === "win32", found ${shellForms} of 2`,
    );

  // The printed-publish surface: exactly two publishArgs( occurrences, one exact definition
  // and one exact caller, and one "publish" argv literal.
  const publishArgsCalls = count(/\bpublishArgs\s*\(/g);
  if (publishArgsCalls !== 2)
    problems.push(
      `expected exactly two publishArgs( occurrences (definition and one printed-command caller), found ${publishArgsCalls}`,
    );
  if (!PUBLISH_ARGS_DEFINITION.test(code))
    problems.push(
      'publishArgs must return the pinned npm publish argv: ["publish", tarball, "--access", "public", "--tag", "latest", ...REGISTRY_PINS]',
    );
  if (!PUBLISH_ARGS_CALL.test(code))
    problems.push("publishArgs must be called exactly once, as npmCommand(publishArgs(entry.tarball))");
  const publishLiterals = count(PUBLISH_LITERAL);
  if (publishLiterals !== 1)
    problems.push(`expected exactly one "publish" argv literal (inside publishArgs), found ${publishLiterals}`);

  // N2/N3, and the spawn names: no other spawn surface, dynamic import, require,
  // createRequire, getBuiltinModule or Bun.
  const forbidden = [...new Set(code.match(FORBIDDEN_SPAWN) ?? [])].sort();
  if (forbidden.length > 0) problems.push(`forbidden spawn surface: ${forbidden.join(", ")}`);
  for (const [label, pattern] of FORBIDDEN_LOADERS)
    if (pattern.test(code)) problems.push(`forbidden module-loading surface: ${label}`);

  return problems;
}

test("OCTX-925: the stub packer's spawn set is pinned to the one child_process import and two execFile calls", async () => {
  const source = await readFile(PACKER, "utf8");
  const code = executableSource(source);
  // Positive controls: the real script was read, comments were stripped, and the tokens
  // this pin counts are present in the stripped code.
  expect(code).toContain("import { execFile as execFileCallback }");
  expect(code).toContain("const execFile = promisify(execFileCallback)");
  expect(code.match(/\bexecFile\s*\(/g)).toHaveLength(2);
  expect(code).toContain("publishArgs(");
  expect(source).toMatch(/\bspawn\b/);
  expect(code).not.toMatch(/\bspawn\b/);
  expect(spawnPinProblems(source)).toEqual([]);
  // A RegExp.exec method call is not a process spawn (negative control, N5).
  expect(spawnPinProblems(`${source}\nconst match = /x/.exec("x");\n`)).toEqual([]);
});

test("OCTX-925: the spawn pin fails closed on an empty or unrelated source", () => {
  for (const source of ["", "export const unrelated = 1;\n"]) {
    const problems = spawnPinProblems(source);
    expect(problems.length, JSON.stringify(source)).toBeGreaterThan(0);
    expect(problems.join("\n"), JSON.stringify(source)).toMatch(/found 0/);
  }
});

test("OCTX-925: every added spawn surface, changed argv, extra import or publishArgs call is refused with its own named violation", async () => {
  const source = await readFile(PACKER, "utf8");
  const importLine = 'import { execFile as execFileCallback } from "node:child_process";';
  const versionCall = 'execFile("npm", ["--version"], { shell: process.platform === "win32" })';
  const cases: Array<[string, string, RegExp]> = [
    [
      "the promisified execFileCallback called directly",
      `${source}\nexecFileCallback("npm", ["dist-tag", "add", "t", "latest"], () => {});\n`,
      /expected execFileCallback to appear exactly 2 times .* found 3/,
    ],
    [
      "execFile.call",
      `${source}\nexecFile.call(null, "npm", ["publish"]);\n`,
      /expected execFile to appear exactly 4 times .* found 5/,
    ],
    [
      "execFile.apply",
      `${source}\nexecFile.apply(null, ["npm", ["publish"]]);\n`,
      /expected execFile to appear exactly 4 times .* found 5/,
    ],
    [
      "an execFile alias",
      `${source}\nconst run = execFile;\nrun("npm", ["publish"]);\n`,
      /expected execFile to appear exactly 4 times .* found 5/,
    ],
    [
      "a second execFile call",
      `${source}\nawait execFile("npm", ["view", "x"]);\n`,
      /expected exactly 2 execFile calls, found 3/,
    ],
    [
      "a rebound promisify",
      source.replace(
        "const execFile = promisify(execFileCallback);",
        "const execFile = promisify(execFileCallback.bind(null));",
      ),
      /expected exactly one promisify\(execFileCallback\), bound into execFile/,
    ],
    [
      "a spawn-capable named import from the local pair-receipt module",
      `${source.replace(
        'import { PLATFORMS, REGISTRY_PINS, LAUNCHER as RELEASE_LAUNCHER } from "./pair-receipt.mjs";',
        'import { PLATFORMS, REGISTRY_PINS, LAUNCHER as RELEASE_LAUNCHER, fetchPairReceipt } from "./pair-receipt.mjs";',
      )}\nfetchPairReceipt("1.0.0");\n`,
      /"\.\/pair-receipt\.mjs" must import exactly PLATFORMS, REGISTRY_PINS, LAUNCHER as RELEASE_LAUNCHER; found .*fetchPairReceipt/,
    ],
    [
      "another local module import",
      `import { verifyPublished } from "./qualification/registry-visibility.mjs";\n${source}`,
      /unexpected local import source: "\.\/qualification\/registry-visibility\.mjs"/,
    ],
    [
      "a renamed isMain import",
      source.replace('import { isMain } from "./is-main.mjs";', 'import { isMain as main } from "./is-main.mjs";'),
      /"\.\/is-main\.mjs" must import exactly isMain; found isMain as main/,
    ],
    [
      "a second child_process import",
      `${source}\nimport { execFile as run } from "node:child_process";\n`,
      /expected exactly one child_process reference, found 2/,
    ],
    [
      "a new node:module import",
      `import { createRequire } from "node:module";\n${source}`,
      /unexpected import source: "node:module"/,
    ],
    [
      "a spawn import beside the allowed child_process import",
      source.replace(importLine, 'import { execFile as execFileCallback, spawn } from "node:child_process";'),
      /forbidden spawn surface: spawn/,
    ],
    [
      "a trailing comma in the child_process import",
      source.replace(importLine, 'import { execFile as execFileCallback, } from "node:child_process";'),
      /the only child_process import must be/,
    ],
    ["a Bun spawn", `${source}\nawait Bun.$\`npm publish\`;\n`, /forbidden module-loading surface: Bun/],
    [
      "a shell shorthand",
      source.replace(versionCall, 'execFile("npm", ["--version"], { shell })'),
      /every shell occurrence must be the exact option shell: process\.platform === "win32", found 1 of 2/,
    ],
    [
      "a computed shell key",
      source.replace(versionCall, 'execFile("npm", ["--version"], { ["shell"]: true })'),
      /every shell occurrence must be the exact option shell: process\.platform === "win32", found 1 of 2/,
    ],
    [
      "a quoted shell key",
      source.replace(versionCall, 'execFile("npm", ["--version"], { "shell": true })'),
      /every shell occurrence must be the exact option shell: process\.platform === "win32", found 1 of 2/,
    ],
    [
      "a spread in the options object",
      source.replace(versionCall, 'execFile("npm", ["--version"], { ...opts })'),
      /the npm version call must be execFile\("npm", \["--version"\], \{ shell: process\.platform === "win32" \}\)/,
    ],
    [
      "a spread beside the shell option",
      source.replace(versionCall, 'execFile("npm", ["--version"], { ...opts, shell: process.platform === "win32" })'),
      /the npm version call must be execFile\("npm", \["--version"\], \{ shell: process\.platform === "win32" \}\)/,
    ],
    [
      "a backtick import specifier",
      source.replace('from "node:child_process";', "from `node:child_process`;"),
      /unexpected import statement: import \{ execFile as execFileCallback \} from `node:child_process`;/,
    ],
    [
      "a dynamic import()",
      `${source}\nawait import(\`node:child_process\`);\n`,
      /forbidden module-loading surface: dynamic import\(\)/,
    ],
    [
      "a require() call",
      `${source}\nconst cp = require("node:child_process");\n`,
      /forbidden module-loading surface: require\(\)/,
    ],
    [
      "createRequire",
      `${source}\nconst req = createRequire(import.meta.url);\nreq(\`child_process\`);\n`,
      /forbidden module-loading surface: createRequire/,
    ],
    [
      "a changed executable",
      source.replace('execFile("npm", ["pack"', 'execFile("node", ["pack"'),
      /the npm pack call must be execFile\("npm"/,
    ],
    [
      "a changed pack argv",
      source.replace('["pack", "--pack-destination"', '["publish", "--pack-destination"'),
      /the npm pack call must be execFile\("npm"/,
    ],
    [
      "a changed version argv",
      source.replace('["--version"]', '["--help"]'),
      /the npm version call must be execFile\("npm", \["--version"\]/,
    ],
    ["a removed version call", source.replace(versionCall, "null"), /expected exactly 2 execFile calls, found 1/],
    [
      "a third publishArgs( occurrence",
      source.replace(
        "npmCommand(publishArgs(entry.tarball))",
        "npmCommand(publishArgs(entry.tarball)), npmCommand(publishArgs(entry.tarball))",
      ),
      /expected exactly two publishArgs\( occurrences .* found 3/,
    ],
    [
      "a second publish literal",
      `${source}\nconst inlinePublish = ["publish", "inline"];\n`,
      /expected exactly one "publish" argv literal \(inside publishArgs\), found 2/,
    ],
    [
      "a changed publishArgs argv",
      source.replace(
        '["publish", tarball, "--access", "public", "--tag", "latest", ...REGISTRY_PINS]',
        '["publish", tarball, "--provenance", ...REGISTRY_PINS]',
      ),
      /publishArgs must return the pinned npm publish argv/,
    ],
  ];
  for (const name of ["spawnSync", "exec", "execSync", "execFileSync", "fork"])
    cases.push([
      `an imported ${name} spawn surface`,
      source.replace(importLine, `import { ${name} } from "node:child_process";\n${importLine}`),
      new RegExp(`forbidden spawn surface: ${name}`),
    ]);
  // Collect every row's result instead of stopping at the first failure, so a mutation of
  // the CHECK itself shows its full predicted subset of red rows (the mutation-evidence
  // rows: relaxing one assertion reddens only the cases it owns).
  const failures: string[] = [];
  for (const [label, mutated, expected] of cases) {
    if (mutated === source) {
      failures.push(`${label}: the mutation did not change the nested source`);
      continue;
    }
    const problems = spawnPinProblems(mutated);
    const text = problems.join("\n");
    if (problems.length === 0) failures.push(`${label}: no problem reported`);
    else if (!expected.test(text)) failures.push(`${label}: expected ${expected}, got: ${text}`);
  }
  expect(failures).toEqual([]);
});
