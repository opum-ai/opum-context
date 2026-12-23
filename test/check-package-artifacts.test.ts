/**
 * check-package-artifacts.test.ts — exercises `scripts/check-package-artifacts.mjs` (LCLI-513).
 *
 * THE FAILURE THIS GUARDS AGAINST IS SILENT, so the tests are written as the two halves of a
 * gate proof rather than as a demonstration that the script runs. A bare `git add -A` stages a
 * deletion for any tracked file merely absent from the working tree, and afterwards the index
 * matches the tree: `git status` says clean, `git diff HEAD -- npm/` is empty, and the commit that
 * just deleted a platform package says "tracker-only". quest-cli lost `npm/quest-darwin-arm64/`
 * exactly this way on 2026-09-15. Nothing here would have refused it: release.yml compared the set,
 * and release.yml is `workflow_dispatch` only.
 *
 * REJECTION is one test per failure shape, each red for ITS OWN reason and each asserting on the
 * message rather than the exit code alone — two different failures wear the same red, and a gate
 * that is always red agrees with every expectation you bring to it:
 *
 *   - a declared package with no directory (the incident) — names the lost package;
 *   - a directory nothing declares                        — names the orphan;
 *   - a manifest that does not parse                      — names the file;
 *   - a manifest whose name disagrees with its directory  — names both;
 *   - a manifest with no explicit `files` list            — names the discovered-set risk;
 *   - a `files` list present but WRONG (other binary,
 *     extra entry, empty, non-string)                     — names actual vs expected; presence
 *                                                           alone passed a manifest that packs to
 *                                                           package.json only;
 *   - a stray file, a hidden directory, or a foreign
 *     optionalDependencies key                            — each named;
 *   - the release matrix disagreeing with package.json    — uses release.yml's own sentence;
 *   - an @opum-ai/lore alias that is missing, has no    — each named (OCTX-835): the alias is a
 *     package.json, pins a range or another version,      package this repository publishes and
 *     or carries a second dependency                      nothing else declares that it exists;
 *   - a tree the script cannot evaluate at all            — non-zero, never a pass.
 *
 * ACCEPTANCE is tested as deliberately as rejection: a clean fixture is green, and so is the real
 * repository, with and without the matrix argument release.yml passes.
 *
 * WIRING is asserted last because a correct script nobody invokes gates nothing: ci.yml must run
 * it on every pull request through `check:packages`, release.yml must call the same file, and the
 * inline copy release.yml used to carry must stay gone — one assertion, two call sites.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as yaml from "js-yaml";

const REPO_ROOT = join(import.meta.dir, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-package-artifacts.mjs");
const CI_WORKFLOW = join(REPO_ROOT, ".github", "workflows", "ci.yml");
const RELEASE_WORKFLOW = join(REPO_ROOT, ".github", "workflows", "release.yml");

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];

interface FixtureOptions {
  /** Platforms to declare in root optionalDependencies. */
  declared?: string[];
  /** Platforms to create directories for under npm/. */
  onDisk?: string[];
  /** Per-platform overrides of the manifest text written to npm/<p>/package.json. */
  manifestText?: Record<string, string>;
  /** Per-platform overrides of the parsed manifest, applied before serialisation. */
  manifest?: Record<string, (manifest: Record<string, unknown>) => Record<string, unknown>>;
  /** Replace the root package.json text wholesale. */
  rootText?: string;
  /** Whether to create npm/lore-alias/ (default true, so a clean fixture is clean). */
  alias?: boolean;
  /** Replace the alias package.json text wholesale (still written inside npm/lore-alias/). */
  aliasText?: string;
  /** Override fields of the parsed alias manifest before serialisation. */
  aliasManifest?: (manifest: Record<string, unknown>) => Record<string, unknown>;
}

/** The version every fixture declares, root and alias alike. */
const FIXTURE_VERSION = "0.7.0";

function platformManifest(platform: string): Record<string, unknown> {
  return {
    name: `@opum-ai/context-${platform}`,
    version: FIXTURE_VERSION,
    os: [platform.split("-")[0]],
    cpu: [platform.split("-")[1]],
    files: [platform.startsWith("win32-") ? "bin/opum-context.exe" : "bin/opum-context"],
  };
}

/** The alias manifest in its well-formed shape (OCTX-835): exact pin, one dependency, `lore` bin. */
function aliasManifest(): Record<string, unknown> {
  return {
    name: "@opum-ai/lore",
    version: FIXTURE_VERSION,
    bin: { lore: "./bin/lore.cjs" },
    files: ["bin/lore.cjs", "README.md", "LICENSE"],
    engines: { node: ">=18" },
    // DEC-331: every shipped manifest declares public access; the alias validator refuses it absent
    // or scoped, so the clean fixture must carry it.
    publishConfig: { access: "public" },
    dependencies: { "@opum-ai/context": FIXTURE_VERSION },
  };
}

function fixture(options: FixtureOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), "lore-check-package-artifacts-"));
  const declared = options.declared ?? PLATFORMS;
  const onDisk = options.onDisk ?? PLATFORMS;
  const rootText =
    options.rootText ??
    JSON.stringify(
      {
        name: "@opum-ai/context",
        version: FIXTURE_VERSION,
        optionalDependencies: Object.fromEntries(declared.map((p) => [`@opum-ai/context-${p}`, FIXTURE_VERSION])),
      },
      null,
      2,
    );
  writeFileSync(join(root, "package.json"), `${rootText}\n`);
  mkdirSync(join(root, "npm"), { recursive: true });
  for (const platform of onDisk) {
    mkdirSync(join(root, "npm", platform), { recursive: true });
    const text =
      options.manifestText?.[platform] ??
      JSON.stringify((options.manifest?.[platform] ?? ((m) => m))(platformManifest(platform)), null, 2);
    writeFileSync(join(root, "npm", platform, "package.json"), `${text}\n`);
  }
  // The alias is part of a well-formed tree; withholding it is the finding one test below asserts.
  if (options.alias ?? true) {
    mkdirSync(join(root, "npm", "lore-alias"), { recursive: true });
    const text = options.aliasText ?? JSON.stringify((options.aliasManifest ?? ((m) => m))(aliasManifest()), null, 2);
    writeFileSync(join(root, "npm", "lore-alias", "package.json"), `${text}\n`);
  }
  return root;
}

function run(root: string, ...args: string[]) {
  // `node`, not `process.execPath`: ci.yml and release.yml both invoke the script under node, and
  // a test that ran it under bun would be measuring a runtime neither call site uses.
  return spawnSync("node", [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
}

describe("check-package-artifacts.mjs accepts", () => {
  test("a fixture whose npm/ directories match optionalDependencies exactly", () => {
    const root = fixture();
    const result = run(root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("holds exactly the 6 platform packages");
  });

  test("the same fixture when the release matrix names the same set", () => {
    const result = run(fixture(), "--platforms", PLATFORMS.join(" "));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("the real repository, which is what ci.yml gates", () => {
    const result = run(REPO_ROOT);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("the real repository against release.yml's matrix names, which is what release.yml gates", () => {
    // Read the names out of release.yml's setup job rather than restating them here, so this test
    // fails when the matrix and package.json drift — which is the release-side half of the gate.
    const setupRun = releaseWorkflow().jobs.setup?.steps?.find((s) => s.run?.includes("matrix="))?.run ?? "";
    const literal = /matrix='(\[.*\])'/.exec(setupRun)?.[1];
    expect(literal).toBeDefined();
    const names = (JSON.parse(literal as string) as Array<{ name: string }>).map((p) => p.name);
    const result = run(REPO_ROOT, "--platforms", names.join(" "));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

describe("check-package-artifacts.mjs rejects, each for its own reason", () => {
  test("a declared platform whose npm/ directory is missing — the git add -A incident", () => {
    const root = fixture({ onDisk: PLATFORMS.filter((p) => p !== "win32-arm64") });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("::error::platform set mismatch");
    expect(result.stderr).toContain("@opum-ai/context-win32-arm64");
    expect(result.stderr).toContain("npm/win32-arm64/ is missing");
    expect(result.stderr).toContain("git add -A");
  });

  test("a directory under npm/ that optionalDependencies does not declare", () => {
    const root = fixture({ onDisk: [...PLATFORMS, "freebsd-x64"] });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm/freebsd-x64/ exists, but root package.json optionalDependencies declares no");
  });

  test("every problem, not just the first — a missing AND an extra directory in one run", () => {
    const root = fixture({ onDisk: [...PLATFORMS.filter((p) => p !== "linux-x64"), "freebsd-x64"] });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm/linux-x64/ is missing");
    expect(result.stderr).toContain("npm/freebsd-x64/ exists");
    expect(result.stderr).toContain("2 platform package problem(s)");
  });

  test("a platform package.json that does not parse", () => {
    const root = fixture({ manifestText: { "linux-arm64": '{ "name": "@opum-ai/context-linux-arm64", ' } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join("npm", "linux-arm64", "package.json")} does not parse`);
  });

  test("a platform directory with no package.json in it", () => {
    const root = fixture();
    rmSync(join(root, "npm", "darwin-x64", "package.json"));
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join("npm", "darwin-x64", "package.json")} is missing`);
  });

  test("a platform package whose name disagrees with its directory", () => {
    const root = fixture({ manifest: { "darwin-arm64": (m) => ({ ...m, name: "@opum-ai/context-darwin-x64" }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('name is "@opum-ai/context-darwin-x64", expected "@opum-ai/context-darwin-arm64"');
  });

  test("a platform package with no explicit files list", () => {
    const root = fixture({
      manifest: {
        "win32-x64": (m) => {
          const { files: _files, ...rest } = m;
          return rest;
        },
      },
    });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join("npm", "win32-x64", "package.json")}: has no explicit "files" list`);
  });

  test("a platform package whose files list is empty", () => {
    const root = fixture({ manifest: { "linux-x64": (m) => ({ ...m, files: [] }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${join("npm", "linux-x64", "package.json")}: "files" is [], expected exactly ["bin/opum-context"]`,
    );
  });

  test("a platform package whose files list names the wrong binary — packs to package.json alone", () => {
    // Measured during review: a darwin manifest declaring bin/opum-context.exe passes a presence-only
    // check and `npm pack --dry-run` yields ONE file. Presence is not content.
    const root = fixture({ manifest: { "darwin-arm64": (m) => ({ ...m, files: ["bin/opum-context.exe"] }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${join("npm", "darwin-arm64", "package.json")}: "files" is ["bin/opum-context.exe"], expected exactly ["bin/opum-context"]`,
    );
  });

  test("a win32 platform package whose files list names the non-Windows binary", () => {
    const root = fixture({ manifest: { "win32-x64": (m) => ({ ...m, files: ["bin/opum-context"] }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    // The path matters: a script with the os token inverted emits this very sentence for the five
    // NON-win32 manifests, and an assertion without the path would pass on that (mutation M22).
    expect(result.stderr).toContain(
      `${join("npm", "win32-x64", "package.json")}: "files" is ["bin/opum-context"], expected exactly ["bin/opum-context.exe"]`,
    );
  });

  test("a platform package whose files list carries an extra entry nothing qualified", () => {
    const root = fixture({ manifest: { "linux-arm64": (m) => ({ ...m, files: ["bin/opum-context", "LICENSE"] }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `${join("npm", "linux-arm64", "package.json")}: "files" is ["bin/opum-context","LICENSE"], expected exactly ["bin/opum-context"]`,
    );
  });

  test("a platform package whose files list holds a non-string entry", () => {
    const root = fixture({ manifest: { "linux-x64": (m) => ({ ...m, files: ["bin/opum-context", 3] }) } });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"files" must be a list of non-empty strings, found ["bin/opum-context",3]');
  });

  test("a non-directory entry under npm/", () => {
    const root = fixture();
    writeFileSync(join(root, "npm", "README.md"), "stray\n");
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${join("npm", "README.md")} is not a directory`);
  });

  test("a hidden DIRECTORY under npm/ counts as an extra platform; a hidden FILE does not", () => {
    const hidden = fixture();
    mkdirSync(join(hidden, "npm", ".stale-darwin-x64"));
    const dirResult = run(hidden);
    expect(dirResult.status).toBe(1);
    expect(dirResult.stderr).toContain(
      "npm/.stale-darwin-x64/ exists, but root package.json optionalDependencies declares no",
    );

    const dsStore = fixture();
    writeFileSync(join(dsStore, "npm", ".DS_Store"), "");
    const fileResult = run(dsStore);
    expect(fileResult.stderr).toBe("");
    expect(fileResult.status).toBe(0);
  });

  test("an optionalDependencies key that is not an @opum-ai/context-<platform> package", () => {
    const rootText = JSON.stringify({
      name: "@opum-ai/context",
      version: "0.7.0",
      optionalDependencies: {
        ...Object.fromEntries(PLATFORMS.map((p) => [`@opum-ai/context-${p}`, "0.7.0"])),
        fsevents: "2.3.3",
      },
    });
    const result = run(fixture({ rootText }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'optionalDependencies key "fsevents" is not of the form @opum-ai/context-<platform>',
    );
  });

  test("a release matrix that disagrees with optionalDependencies, in release.yml's own words", () => {
    const result = run(fixture(), "--platforms", "darwin-arm64 linux-x64");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "platform set mismatch: setup job declares [@opum-ai/context-darwin-arm64, @opum-ai/context-linux-x64], but root package.json optionalDependencies has [",
    );
  });

  test("a root package.json with no optionalDependencies at all", () => {
    const root = fixture({ rootText: JSON.stringify({ name: "@opum-ai/context", version: "0.7.0" }) });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("optionalDependencies is undefined, so no platform package set is declared at all");
  });
});

describe("check-package-artifacts.mjs refuses a broken @opum-ai/lore alias (OCTX-835)", () => {
  // The alias is a package this repository publishes and nothing else declares its existence, so
  // each of these shapes must be a finding here rather than a surprise at release dispatch.
  test("the alias directory missing entirely names it", () => {
    const result = run(fixture({ alias: false }));
    expect(result.status).toBe(1);
    // Built with join(), like the message it matches: the script prints a platform path.
    expect(result.stderr).toContain(`${join("npm", "lore-alias")} is missing, so the @opum-ai/lore alias package`);
  });

  test("an alias directory with no package.json names the file", () => {
    const root = fixture({ alias: false });
    mkdirSync(join(root, "npm", "lore-alias"), { recursive: true });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "package.json is missing; the alias directory exists but nothing in it can be published",
    );
  });

  test("a pin that is a range rather than the exact module version", () => {
    const result = run(
      fixture({
        aliasManifest: (manifest) => ({
          ...manifest,
          dependencies: { "@opum-ai/context": `^${FIXTURE_VERSION}` },
        }),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `the alias pins @opum-ai/context at "^${FIXTURE_VERSION}", expected exactly ${FIXTURE_VERSION}`,
    );
  });

  test("an alias version that differs from the module's", () => {
    const result = run(
      fixture({
        aliasManifest: (manifest) => ({ ...manifest, version: "0.8.0", dependencies: { "@opum-ai/context": "0.8.0" } }),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the alias declares version "0.8.0", expected 0.7.0');
  });

  test("a second dependency, which would install something other than the qualified pair", () => {
    const result = run(
      fixture({
        aliasManifest: (manifest) => ({
          ...manifest,
          dependencies: { ...(manifest.dependencies as Record<string, string>), "node-fetch": "3.0.0" },
        }),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the alias must depend on @opum-ai/context and nothing else");
  });

  test("optional/peer/dev dependencies on the alias", () => {
    const result = run(
      fixture({
        aliasManifest: (manifest) => ({ ...manifest, optionalDependencies: { "@opum-ai/lore-darwin-arm64": "0.7.0" } }),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the alias must not declare optionalDependencies");
  });

  // OCTX-836 F1: a scripts key would run a prepack inside the release job and ship an install
  // hook under @opum-ai/lore. Both directions in one run: the clean fixture is accepted, and the
  // same fixture carrying a scripts key is refused -- the positive control is what shows this
  // gate would pass a clean alias rather than refusing every alias it sees.
  test("a scripts key is refused while the same fixture without one is accepted (OCTX-836 F1)", () => {
    const clean = run(fixture());
    expect(clean.stderr).toBe("");
    expect(clean.status).toBe(0);
    const withScripts = run(
      fixture({
        aliasManifest: (manifest) => ({ ...manifest, scripts: { prepack: 'node -e "process.exit(1)"' } }),
      }),
    );
    expect(withScripts.status).toBe(1);
    expect(withScripts.stderr).toContain('the alias must not declare a "scripts" key');
  });

  test("a bin that is not exactly the legacy `lore` command", () => {
    const result = run(
      fixture({ aliasManifest: (manifest) => ({ ...manifest, bin: { "opum-context": "./bin/lore.cjs" } }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the alias bin must be exactly {"lore": ...}');
  });

  // The KEY being right is not enough: a bin pointing at a file `files` does not ship installs a
  // command that resolves to nothing, and no other gate in the tree would notice.
  test("a bin whose target is not in the published files list", () => {
    const result = run(fixture({ aliasManifest: (manifest) => ({ ...manifest, bin: { lore: "./bin/nope.cjs" } }) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('which its "files" list does not ship');
  });

  test("an alias with no files list at all", () => {
    const result = run(
      fixture({
        aliasManifest: (manifest) => {
          const { files, ...rest } = manifest as Record<string, unknown>;
          void files;
          return rest;
        },
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the alias must carry an explicit "files" list');
  });
});

describe("check-package-artifacts.mjs never passes a tree it could not evaluate", () => {
  test("npm/ missing entirely is a finding about the tree, exit 1, naming every declared package", () => {
    const root = fixture();
    rmSync(join(root, "npm"), { recursive: true });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not exist, so EVERY declared platform package is missing");
    expect(result.stderr).toContain("@opum-ai/context-win32-arm64");
  });

  test("a root that is not a directory is exit 2 with an explicit not-a-pass message", () => {
    const result = run(join(tmpdir(), "lore-check-package-artifacts-does-not-exist"));
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("could not be evaluated");
    expect(result.stderr).toContain("not a pass");
  });

  test("a root package.json that does not parse is exit 2", () => {
    const root = fixture({ rootText: "{ not json" });
    const result = run(root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("could not read");
  });

  test("no environment variable can repoint the gate — only --root", () => {
    // An env fallback once existed (LORE_PACKAGE_CHECK_ROOT) and appeared in no workflow, test or
    // usage string; a gate that can be silently redirected is not a gate. Run WITHOUT --root, the
    // way ci.yml does: an honoured fallback would point at nothing and exit 2, and a first draft of
    // this test that passed --root could not tell (mutation M28). The success line names the root
    // it evaluated, so the assertion is on the object measured, not only the exit code.
    const env = { ...process.env, LORE_PACKAGE_CHECK_ROOT: "/nonexistent", LORE_PACKAGE_ROOT: "/nonexistent" };
    const result = spawnSync("node", [SCRIPT], { encoding: "utf8", env });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`under ${resolve(REPO_ROOT)}`);
  });

  test("--platforms with no value is a usage error, exit 2", () => {
    const result = run(fixture(), "--platforms");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--platforms needs a space-separated list of platform names");
    expect(result.stderr).toContain("usage:");
  });

  test("an unknown argument is a usage error, exit 2", () => {
    const result = run(fixture(), "--bogus");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown argument: --bogus");
    expect(result.stderr).toContain("usage:");
  });
});

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface WorkflowJob {
  if?: string;
  needs?: string[] | string;
  steps?: WorkflowStep[];
  "continue-on-error"?: boolean;
}
interface WorkflowDoc {
  on: Record<string, unknown>;
  jobs: Record<string, WorkflowJob>;
}

function loadWorkflow(path: string): WorkflowDoc {
  return yaml.load(readFileSync(path, "utf8"), { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
}
function releaseWorkflow(): WorkflowDoc {
  return loadWorkflow(RELEASE_WORKFLOW);
}

/** The standard ways of leaving a gate present but unable to stop anything (see release-workflow.test.ts). */
const NEUTERING_RUN_PATTERNS = [/\|\|\s*true/, /\|\|\s*:/, /;\s*true\s*$/m, /set\s+\+e/];

describe("the set assertion is ONE script invoked from two call sites", () => {
  test("package.json's check:packages runs the script", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["check:packages"]).toBe("node scripts/check-package-artifacts.mjs");
  });

  test("ci.yml runs check:packages on every pull request, ungated by any other job", () => {
    const doc = loadWorkflow(CI_WORKFLOW);
    expect(Object.keys(doc.on)).toContain("pull_request");
    const job = doc.jobs["package-set"];
    expect(job).toBeDefined();
    // No `needs:` — an upstream failure would make this context absent rather than red — and
    // no continue-on-error, which would let the workflow succeed past a red set.
    expect(job?.needs).toBeUndefined();
    expect(job?.["continue-on-error"]).toBeUndefined();
    const step = job?.steps?.find((s) => s.run?.includes("check:packages"));
    expect(step?.run?.trim()).toBe("bun run check:packages");
    for (const pattern of NEUTERING_RUN_PATTERNS) expect(step?.run ?? "").not.toMatch(pattern);
  });

  test("release.yml's verify-versions job calls the same script with the matrix names", () => {
    const job = releaseWorkflow().jobs["verify-versions"];
    const step = job?.steps?.find((s) => s.run?.includes("scripts/check-package-artifacts.mjs"));
    expect(step).toBeDefined();
    expect(step?.run).toContain('--platforms "$PLATFORM_NAMES_SPACE"');
    expect(step?.env?.PLATFORM_NAMES_SPACE).toBe("${{ needs.setup.outputs.namesSpace }}");
    expect(job?.["continue-on-error"]).toBeUndefined();
    for (const pattern of NEUTERING_RUN_PATTERNS) expect(step?.run ?? "").not.toMatch(pattern);
  });

  test("release.yml no longer carries its own inline copy of the set comparison", () => {
    // Two comparisons of the same set can disagree; the release-side one was the only one that
    // existed and it ran only on a manual dispatch. It moved into the script — so its inline
    // remnants must stay gone, or this reverts to two assertions that drift.
    const text = readFileSync(RELEASE_WORKFLOW, "utf8");
    expect(text).not.toContain("declaredPkgNames");
    expect(text).not.toContain("optionalDepNames");
  });
});

test("neither package.json asks for Bun, and both ask for Node 18 or newer (OCTX-958)", () => {
  for (const path of ["package.json", join("npm", "lore-alias", "package.json")]) {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8")) as {
      engines?: Record<string, string>;
    };
    expect(pkg.engines?.bun).toBeUndefined();
    expect(pkg.engines?.node).toBe(">=18");
  }
});
