import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODULE_NAME, validateAliasManifest } from "../scripts/lore-alias-package.mjs";
import { legacyCommandHandlerNames } from "../src/cli.ts";
import {
  LEGACY_ALIAS_MARKER,
  LEGACY_ONLY_COMMANDS,
  LEGACY_VERB_TARGETS,
  MODULE_PACKAGE_NAME,
} from "../src/core/legacy-alias.ts";
import { buildManifest, legacyManifestCommandNames } from "../src/core/manifest.ts";

/**
 * OCTX-835 / DEC-317 (a4), (a6) Q1-Q2 and (a10). The `@opum-ai/lore` alias: it
 * builds no binary, prepends a reserved first argv token, and the module consumes
 * that token before anything else reads argv.
 *
 * (a4)'s conditions, which (a6) Q2 applies here unchanged, are evidenced one test
 * each: nothing ambient sets the marker (1); the token is accepted only first (2);
 * neither the verbs nor the token appear in help or manifest without it (3); and
 * the alias is removed at the end of the window (4), which is a release-time fact
 * this suite cannot hold — the marker file names it instead.
 *
 * The marker is an ARGUMENT, so a person can type it. Nothing here claims
 * otherwise: the property tested is that no ambient path sets it.
 */

const ROOT = join(import.meta.dir, "..");
const MAIN = join(ROOT, "src/cli.ts");
const MODULE_WRAPPER = join(ROOT, "bin/opum-context.cjs");
const ALIAS_BIN = join(ROOT, "npm/lore-alias/bin/lore.cjs");

/** A verb no module command could ever be, used as the ordinary-unknown-argument control. */
const MADE_UP_VERB = "no-such-verb-octx835";

/** The marker's flag-shaped stem, as the router names it in an unknown-option refusal. */
const MARKER_FLAG = LEGACY_ALIAS_MARKER.split("=")[0] ?? LEGACY_ALIAS_MARKER;

function cli(argv: readonly string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [MAIN, ...argv], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    cwd: ROOT,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
}

function commandNames(stdout: string): string[] {
  return (JSON.parse(stdout).data.commands as { name: string }[]).map((entry) => entry.name);
}

test("the alias launcher repeats the marker constant exactly", () => {
  const launcher = readFileSync(ALIAS_BIN, "utf8");
  expect(launcher).toContain(`const LEGACY_ALIAS_MARKER = ${JSON.stringify(LEGACY_ALIAS_MARKER)};`);
});

// The legacy half of the lockstep seam the module's own surface already has: a
// verb advertised under the marker must be one the router can actually reach.
test("the legacy manifest and the legacy handler table name the same verbs, in order", () => {
  expect(legacyManifestCommandNames()).toEqual([...legacyCommandHandlerNames()]);
  expect(legacyManifestCommandNames()).toEqual([...LEGACY_ONLY_COMMANDS]);
});

// NAMES ARE NOT ENOUGH (review finding, 2026-12-09): a mutation that swapped the two TARGETS
// left the name-level assertions green, because the manifest would have described the wrong verb
// while the handler still ran the right one. This pins the derivation itself — every field but
// the name and the example lines must be the target's — so a mis-mapped target is red here.
test("each legacy manifest entry is its target verb, renamed and nothing else", () => {
  const legacyManifest = buildManifest(true);
  const moduleManifest = buildManifest();
  for (const [legacyName, target] of Object.entries(LEGACY_VERB_TARGETS)) {
    const legacy = legacyManifest.commands.find((command) => command.name === legacyName);
    const source = moduleManifest.commands.find((command) => command.name === target);
    if (legacy === undefined || source === undefined)
      throw new Error(`${legacyName} -> ${target} is not in the manifest`);
    expect({ ...legacy, name: target, examples: source.examples }).toEqual(source);
  }
});

// The other side of the same seam, independent of the map: the HANDLER each legacy verb runs is
// the target's, proved by its own diagnostic. `context` and `tasks` fail differently, so a swap
// that the manifest test caught is also caught here even if both were edited together.
test("each legacy verb runs its target handler, proved by that handler's own diagnostic", () => {
  const expected = { context: "`lore pack` needs a concept id", tasks: "`lore rollup` needs a concept id" };
  for (const [legacyName, diagnostic] of Object.entries(expected)) {
    const result = cli([LEGACY_ALIAS_MARKER, legacyName, "--json"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(diagnostic);
  }
});

test("the alias manifest pins @opum-ai/context exactly at the module version", () => {
  const alias = JSON.parse(readFileSync(join(ROOT, "npm/lore-alias/package.json"), "utf8"));
  const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  expect(alias.name).toBe("@opum-ai/lore");
  expect(alias.version).toBe(root.version);
  expect(alias.dependencies).toEqual({ [MODULE_NAME]: root.version });
  expect(Object.keys(alias.bin)).toEqual(["lore"]);
  // DEC-317 (a10) P7 design point 3: the dated window, mirrored from quest's alias.
  expect(alias.description).toBe(
    "Compatibility alias for @opum-ai/context: the legacy lore command, kept until at least 1 April 2027.",
  );
});

// OCTX-836 F1: a scripts key is a lifecycle hook. The release step packs the alias with
// --ignore-scripts, and this refusal is the source-tree half of the same fence. Proved both
// ways in one run: the clean manifest is accepted, and the same manifest carrying a scripts
// key is refused -- including an empty object and null, because presence alone is the rule.
test("the alias validator accepts a clean manifest and refuses any scripts key (OCTX-836 F1)", () => {
  const clean = {
    name: "@opum-ai/lore",
    version: "0.7.0",
    bin: { lore: "./bin/lore.cjs" },
    files: ["bin/lore.cjs", "README.md", "LICENSE"],
    // DEC-331: every shipped manifest declares public access; the validator refuses it absent.
    publishConfig: { access: "public" },
    dependencies: { [MODULE_NAME]: "0.7.0" },
  };
  expect(validateAliasManifest(clean, "0.7.0")).toEqual([]);
  for (const scripts of [{ prepack: 'node -e "process.exit(1)"' }, {}, null]) {
    expect(validateAliasManifest({ ...clean, scripts }, "0.7.0")).toEqual([
      'the alias must not declare a "scripts" key',
    ]);
  }
});

// (a4) condition 1, and (a6) Q1: without the marker each legacy verb is refused
// exactly as an unknown one — same status, same stdout, same stderr.
test("context and tasks without the marker are refused exactly as unknown verbs", () => {
  for (const mode of ["--json", "--plain"]) {
    const unknown = cli([MADE_UP_VERB, mode]);
    for (const verb of LEGACY_ONLY_COMMANDS) {
      const legacy = cli([verb, "some-id", mode]);
      expect(legacy.status).not.toBe(0);
      expect(legacy.status).toBe(unknown.status);
      // Replace only the standalone verb: the help hint now carries `opum-context`, whose
      // hyphenated token also contains the substring "context".
      const standalone = new RegExp(`(?<![\\w-])${verb}(?![\\w-])`, "g");
      expect(legacy.stdout.replace(standalone, MADE_UP_VERB)).toBe(unknown.stdout);
      expect(legacy.stderr.replace(standalone, MADE_UP_VERB)).toBe(unknown.stderr);
    }
  }
});

// (a4) condition 2.
test("the legacy verbs appear in neither the help nor the manifest without the marker", () => {
  const manifest = cli(["help", "--json"]);
  expect(manifest.status).toBe(0);
  const names = commandNames(manifest.stdout);
  for (const verb of LEGACY_ONLY_COMMANDS) expect(names).not.toContain(verb);

  const help = cli(["--help", "--plain"]);
  expect(help.status).toBe(0);
  for (const verb of LEGACY_ONLY_COMMANDS) expect(help.stdout).not.toContain(`  ${verb} `);

  // `lore help context` is an unknown command, not the legacy verb's help.
  const topic = cli(["help", "context", "--json"]);
  expect(topic.status).not.toBe(0);
});

// (a4) condition 1: no environment variable sets the marker.
test("no environment variable sets the marker", () => {
  const names = new Set<string>();
  // Every OPUM_CONTEXT_* and LORE_* name the source reads, found by scanning it, so a new
  // variable cannot slip past this test.
  for (const file of new Bun.Glob("src/**/*.ts").scanSync({ cwd: ROOT })) {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const match of text.matchAll(/\b(?:OPUM_CONTEXT|LORE)_[A-Z0-9_]+/g)) names.add(match[0]);
  }
  expect(names.size).toBeGreaterThan(3);

  // Both runs take the same environment, so a variable that changes workspace resolution
  // changes both identically; only a variable that could switch the GATE can tell them apart.
  for (const value of ["1", "true", "lore", LEGACY_ALIAS_MARKER]) {
    const env = Object.fromEntries([...names].map((name) => [name, value]));
    const unknown = cli([MADE_UP_VERB, "--json"], env);
    for (const verb of LEGACY_ONLY_COMMANDS) {
      const legacy = cli([verb, "some-id", "--json"], env);
      expect(legacy.status).not.toBe(0);
      expect(legacy.status).toBe(unknown.status);
      const standalone = new RegExp(`(?<![\\w-])${verb}(?![\\w-])`, "g");
      expect(legacy.stdout.replace(standalone, MADE_UP_VERB)).toBe(unknown.stdout);
      expect(legacy.stderr.replace(standalone, MADE_UP_VERB)).toBe(unknown.stderr);
    }
  }
});

// (a4): accepted only as the FIRST argv token. Anywhere else it is an ordinary
// unknown argument, exactly like a made-up one.
test("the marker anywhere but first is an ordinary unknown argument", () => {
  const made = "--not-the-marker=lore";
  const cases: ReadonlyArray<readonly [string[], string[]]> = [
    [
      ["--json", LEGACY_ALIAS_MARKER, "context"],
      ["--json", made, "context"],
    ],
    [
      ["help", "--json", LEGACY_ALIAS_MARKER],
      ["help", "--json", made],
    ],
    [
      ["context", LEGACY_ALIAS_MARKER, "--json"],
      ["context", made, "--json"],
    ],
    // The leader's own example (2026-12-09): a known command with the marker appended.
    [
      ["pack", "some-id", LEGACY_ALIAS_MARKER, "--json"],
      ["pack", "some-id", made, "--json"],
    ],
  ];
  for (const [late, ordinary] of cases) {
    const a = cli(late);
    const b = cli(ordinary);
    expect(a.status).not.toBe(0);
    expect(a.status).toBe(b.status);
    expect(a.stdout.split(LEGACY_ALIAS_MARKER).join(made)).toBe(b.stdout);
    // The refusal names the unknown argument, so compare with it substituted.
    const name = (token: string) => token.split("=")[0] ?? token;
    expect(a.stderr.split(name(LEGACY_ALIAS_MARKER)).join(name(made))).toBe(b.stderr);
  }
});

// The same property, stated as positive assertions rather than as an equivalence.
// The control is the exit code the verb reaches UNDER the marker: 3 (bundle seam,
// the handler ran). Anywhere else the token is refused at the router, exit 2, and
// names itself — so the legacy verb is never reached.
test("a marker that is not first leaves the legacy verbs disabled", () => {
  const first = cli([LEGACY_ALIAS_MARKER, "context", "some-id", "--json"]);
  expect(first.status).toBe(3);

  for (const argv of [
    ["context", "some-id", LEGACY_ALIAS_MARKER, "--json"],
    ["--json", LEGACY_ALIAS_MARKER, "context", "some-id"],
    ["pack", "some-id", LEGACY_ALIAS_MARKER, "--json"],
  ]) {
    const result = cli(argv);
    expect(result.status).toBe(2);
    expect(result.status).not.toBe(first.status);
    // Refused as an unknown OPTION (the token is flag-shaped), naming it.
    expect(result.stderr).toContain(MARKER_FLAG);
    // And nothing on stdout could be mistaken for the verb's own result.
    expect(result.stdout).toBe("");
  }
});

test("the marker is in neither the help nor the manifest", () => {
  for (const argv of [["help", "--json"], ["--help", "--plain"], []]) {
    const result = cli(argv);
    expect(result.stdout).not.toContain("legacy-alias");
    expect(result.stdout).not.toContain(LEGACY_ALIAS_MARKER);
  }
  const alias = cli([LEGACY_ALIAS_MARKER, "help", "--json"]);
  expect(alias.stdout).not.toContain(LEGACY_ALIAS_MARKER);
});

// (a4) condition 3's other half: under the marker the verbs ARE listed, and the
// marker itself is still not.
test("under the marker the manifest and help list the legacy verbs", () => {
  const manifest = cli([LEGACY_ALIAS_MARKER, "help", "--json"]);
  expect(manifest.status).toBe(0);
  const names = commandNames(manifest.stdout);
  // Appended after the module's own surface, so the module's order is untouched.
  expect(names.slice(-LEGACY_ONLY_COMMANDS.length)).toEqual([...LEGACY_ONLY_COMMANDS]);
  expect(names).toContain("pack");
  expect(names).toContain("rollup");

  const help = cli([LEGACY_ALIAS_MARKER, "--help", "--plain"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("context");
  expect(help.stdout).toContain("tasks");

  const topic = cli([LEGACY_ALIAS_MARKER, "help", "context", "--plain"]);
  expect(topic.status).toBe(0);
  expect(topic.stdout).toContain("lore context");
});

// DEC-317 (a10), P7 design point 1: under the marker, `--version` names the module.
test("the legacy --version names the module; the module's own does not", () => {
  const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const plain = cli([LEGACY_ALIAS_MARKER, "--version", "--plain"]);
  expect(plain.status).toBe(0);
  expect(plain.stdout).toBe(`${root.version} (${MODULE_PACKAGE_NAME})\n`);

  const json = cli([LEGACY_ALIAS_MARKER, "--version", "--json"]);
  expect(json.status).toBe(0);
  const envelope = JSON.parse(json.stdout);
  expect(envelope.kind).toBe("version");
  expect(envelope.data).toEqual({ version: root.version, module: MODULE_PACKAGE_NAME });

  // The module's own invocation is unchanged (design point 1's second half).
  const own = cli(["--version", "--plain"]);
  expect(own.stdout).toBe(`${root.version}\n`);
  const ownJson = JSON.parse(cli(["--version", "--json"]).stdout);
  expect(ownJson.data).toEqual({ version: root.version });
});

test("under the marker a legacy verb reaches the module's handler", () => {
  // No bundle here, so the run stops in the bundle seam (exit 3) rather than at
  // the router: reaching the handler is exactly what this asserts, and an
  // unknown command could not get this far.
  for (const verb of LEGACY_ONLY_COMMANDS) {
    const result = cli([LEGACY_ALIAS_MARKER, verb, "some-id", "--json"]);
    expect(result.status).toBe(3);
    expect(result.stdout).not.toContain("unknown command");
  }
});

/**
 * Builds the layout an install produces, around the REAL alias launcher and the
 * REAL module wrapper: node_modules/@opum-ai/{lore,context,context-<host>}. The
 * one stand-in is the platform binary, a script that runs this source tree's CLI,
 * because the committed binaries are built from a release's source and the marker
 * is new in this one.
 */
function installAlias() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "octx835-")));
  const scope = join(base, "node_modules", "@opum-ai");
  const alias = join(scope, "lore");
  const module = join(scope, "context");
  const host = join(scope, `context-${process.platform}-${process.arch}`);
  mkdirSync(join(alias, "bin"), { recursive: true });
  mkdirSync(join(module, "bin"), { recursive: true });
  mkdirSync(join(host, "bin"), { recursive: true });
  copyFileSync(ALIAS_BIN, join(alias, "bin/lore.cjs"));
  copyFileSync(MODULE_WRAPPER, join(module, "bin/opum-context.cjs"));
  writeFileSync(join(module, "package.json"), JSON.stringify({ name: "@opum-ai/context", version: "0.0.0" }));
  writeFileSync(
    join(host, "package.json"),
    JSON.stringify({ name: `@opum-ai/context-${process.platform}-${process.arch}`, version: "0.0.0" }),
  );
  const executable = join(host, "bin", "opum-context");
  writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(MAIN)} "$@"\n`);
  chmodSync(executable, 0o755);
  return { base, bin: join(alias, "bin/lore.cjs"), moduleBin: join(module, "bin/opum-context.cjs") };
}

function fromInstall(bin: string, argv: readonly string[]) {
  return spawnSync("node", [bin, ...argv], { encoding: "utf8", cwd: ROOT, timeout: 30_000, killSignal: "SIGKILL" });
}

// Windows cannot run this fixture: the module wrapper resolves `opum-context.exe` there, and the
// only stand-in available is a shell script (the committed binaries predate the marker, so the
// real one is not usable either). The marker's own behaviour is still covered on Windows by the
// source-CLI tests above, which need no platform binary; what is lost there is only the
// resolve-and-hand-over step, which the `npm pack` and manifest tests still pin.
test.skipIf(process.platform === "win32")(
  "the alias built into an install layout resolves and runs the module launcher",
  () => {
    const { bin, base } = installAlias();
    const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

    const version = fromInstall(bin, ["--version", "--plain"]);
    expect(version.status).toBe(0);
    expect(version.stdout).toBe(`${root.version} (${MODULE_PACKAGE_NAME})\n`);

    // It runs the MODULE's command surface, plus the legacy verbs.
    const manifest = fromInstall(bin, ["help", "--json"]);
    expect(manifest.status).toBe(0);
    const names = commandNames(manifest.stdout);
    expect(names).toContain("pack");
    for (const verb of LEGACY_ONLY_COMMANDS) expect(names).toContain(verb);

    // And it identifies as `lore`, not as the module's own binary name.
    const help = fromInstall(bin, ["help", "init", "--plain"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("lore init");

    // The module directory's own launcher does NOT expose the legacy verbs: the gate
    // is the marker the alias adds, not the presence of the alias on disk.
    const direct = fromInstall(join(base, "node_modules", "@opum-ai", "context", "bin", "opum-context.cjs"), [
      "context",
      "some-id",
      "--json",
    ]);
    expect(direct.status).toBe(2);
    expect(direct.stderr).toContain("unknown command");
  },
);

test("the alias package builds no binary of its own", () => {
  // Its published files are exactly the launcher, the README and the licence: an
  // alias that grew a binary would be the second binary set Q8 rejects.
  const alias = JSON.parse(readFileSync(join(ROOT, "npm/lore-alias/package.json"), "utf8"));
  expect(alias.files).toEqual(["bin/lore.cjs", "README.md", "LICENSE"]);
  const launcher = readFileSync(ALIAS_BIN, "utf8");
  expect(launcher).toContain('require.resolve("@opum-ai/context/bin/opum-context.cjs")');
  // It hands over in-process: no spawn of its own and no platform probe, so the
  // module wrapper stays the one place either lives.
  expect(launcher).not.toContain("spawn(");
  expect(launcher).not.toContain("process.platform");
});

// The declared `files` list is only a claim; this asserts what `npm pack`
// actually puts in the tarball. It exists because a DECLARED file can be absent
// from the tree and nothing else notices: `.gitignore`'s `npm/*/bin/` silently
// excluded the launcher, `git add npm/lore-alias` staged the directory cleanly,
// and every assertion above still passed on a working tree holding the file.
// `npm pack --dry-run` resolves no dependencies, so it needs no registry.
test("npm pack publishes exactly the launcher, the README and the licence", () => {
  // `npm` is `npm.cmd` on Windows, and a bare name resolves no PATHEXT there.
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  // npm writes ~/.npm/_logs on every run; keep its cache inside a temp dir so the global preload's
  // ~/.npm watch sees no host-state change.
  const cache = mkdtempSync(join(tmpdir(), "octx835-npm-cache-"));
  try {
    const result = spawnSync(npm, ["pack", "--dry-run", "--json"], {
      encoding: "utf8",
      cwd: join(ROOT, "npm/lore-alias"),
      timeout: 120_000,
      env: { ...process.env, npm_config_cache: cache, npm_config_update_notifier: "false" },
    });
    expect(result.status).toBe(0);
    const packed = JSON.parse(result.stdout) as
      | { files: { path: string }[] }[]
      | Record<string, { files: { path: string }[] }>;
    const entry = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
    const files = (entry?.files ?? []).map((file) => file.path).sort();
    expect(files).toEqual(["LICENSE", "README.md", "bin/lore.cjs", "package.json"]);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});
