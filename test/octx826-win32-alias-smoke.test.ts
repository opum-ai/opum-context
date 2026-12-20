/**
 * OCTX-826 / DEC-317 (a5): the win32 alias smoke step on release.yml's win32 legs.
 *
 * RULING (a5): "nothing anywhere runs the ALIAS launchers on Windows. @opum-ai/quest and
 * @opum-ai/lore run the module's binary through npm's .cmd shim there, and the native receipts
 * execute the module binary directly. So: ... opum-tasks' and opum-context's existing win32 legs
 * each add one step. It installs that candidate's alias tarball and its module tarball from the
 * packed files, then runs the alias command through the installed shim: `quest --version` and
 * `lore --version` ... The step fails the leg on any non-zero exit."
 *
 * Two layers are proven here:
 *   1. the wiring: release.yml's win32 legs are the package-qualification build matrix and
 *      release-gate-probe; each carries exactly one step, win32-only, running
 *      scripts/win32-alias-smoke.sh against the packed module and platform tarballs that job
 *      already holds;
 *   2. the script: the step text is executed both ways — a clean shim passes, and a broken shim,
 *      missing module, missing platform or failed install fails the leg. The behaviour tests run
 *      the script with a stub npm on a POSIX host (the Windows .cmd layout is the path they
 *      exercise by naming lore.cmd), and one end-to-end test drives the REAL npm with the real
 *      packed alias and module and a host stand-in platform binary.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import * as yaml from "js-yaml";
import { LEGACY_ALIAS_MARKER, MODULE_PACKAGE_NAME } from "../src/core/legacy-alias.ts";

const ROOT = join(import.meta.dir, "..");
const RELEASE_YML = join(ROOT, ".github", "workflows", "release.yml");
const SCRIPT = join(ROOT, "scripts", "win32-alias-smoke.sh");
const STEP_NAME = "Win32 alias smoke: lore --version through the installed npm .cmd shim (DEC-317 (a5))";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax.
const PROBE_ARTIFACT_DIR = "qualified-packages/ladybug-package-qualification-${{ matrix.name }}-${{ github.run_id }}";

interface WorkflowStep {
  name?: string;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
  run?: string;
  uses?: string;
}

interface WorkflowDoc {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
}

function loadWorkflow(): WorkflowDoc {
  // JSON_SCHEMA: the repository's YAML-safety idiom (rejects YAML 1.1 `on`/`off` booleans).
  return yaml.load(readFileSync(RELEASE_YML, "utf8"), { schema: yaml.JSON_SCHEMA }) as WorkflowDoc;
}

function smokeSteps(doc: WorkflowDoc = loadWorkflow()): Array<{ job: string; step: WorkflowStep }> {
  return Object.entries(doc.jobs).flatMap(([job, spec]) =>
    (spec.steps ?? []).filter((step) => step.name === STEP_NAME).map((step) => ({ job, step })),
  );
}

function repoVersion(): string {
  return (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
}

describe("OCTX-826: release.yml wires the win32 alias smoke into both win32 leg jobs (DEC-317 (a5))", () => {
  test("exactly one step in package-qualification and one in release-gate-probe, and nowhere else", () => {
    const found = smokeSteps();
    expect(found.map(({ job }) => job).sort()).toEqual(["package-qualification", "release-gate-probe"]);
  });

  test("each step is win32-only, uses bash, and runs the one script with the platform and packed dir", () => {
    const doc = loadWorkflow();
    for (const { job, step } of smokeSteps(doc)) {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax.
      expect(step.if).toBe("${{ matrix.os == 'win32' }}");
      expect(step.shell).toBe("bash");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax.
      expect(step.env?.PLATFORM_NAME).toBe("${{ matrix.name }}");
      expect(step.run).toBe('bash scripts/win32-alias-smoke.sh --platform "$PLATFORM_NAME" --packed-dir "$PACKED_DIR"');
      const steps = doc.jobs[job]?.steps ?? [];
      const checkout = steps.findIndex((s) => (s.uses ?? "").startsWith("actions/checkout@"));
      const smoke = steps.findIndex((s) => s.name === STEP_NAME);
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(smoke).toBeGreaterThan(checkout);
    }
  });

  test("matrix.os == 'win32' selects exactly win32-arm64 and win32-x64 from the setup matrix", () => {
    const doc = loadWorkflow();
    const setupRun = (doc.jobs.setup?.steps ?? []).map((s) => s.run ?? "").join("\n");
    const literal = /matrix='(\[[^']+\])'/.exec(setupRun)?.[1];
    expect(literal).toBeDefined();
    const entries = JSON.parse(literal as string) as Array<{ name: string; os: string }>;
    expect(entries.filter((entry) => entry.os === "win32").map((entry) => entry.name)).toEqual([
      "win32-arm64",
      "win32-x64",
    ]);
  });

  test("each job's packed dir is where that job's packed module and platform tarballs live", () => {
    const doc = loadWorkflow();
    const stepOf = (job: string) => smokeSteps(doc).find((entry) => entry.job === job)?.step;
    // package-qualification: the qualification script packs into artifacts/ (its --output dir).
    expect(stepOf("package-qualification")?.env?.PACKED_DIR).toBe("artifacts");
    const build = (doc.jobs["package-qualification"]?.steps ?? []).find((s) =>
      (s.run ?? "").includes("package-qualification.ts"),
    );
    expect(build?.run ?? "").toContain('--output "artifacts/ladybug-package-qualification-');
    // release-gate-probe: the downloaded qualification artifact directory its probe step reads.
    expect(stepOf("release-gate-probe")?.env?.PACKED_DIR).toBe(PROBE_ARTIFACT_DIR);
    const probe = (doc.jobs["release-gate-probe"]?.steps ?? []).find((s) =>
      (s.run ?? "").includes("release-gate-probe.mjs"),
    );
    const probeArtifactLine =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression and shell syntax.
      'artifact_dir="qualified-packages/ladybug-package-qualification-${PLATFORM_NAME}-${{ github.run_id }}"';
    expect(probe?.run ?? "").toContain(probeArtifactLine);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression syntax.
    expect(probe?.env?.PLATFORM_NAME).toBe("${{ matrix.name }}");
    // Each smoke step comes after the step that produced or downloaded its packed files.
    const order = (job: string, earlier: (s: WorkflowStep) => boolean) => {
      const steps = doc.jobs[job]?.steps ?? [];
      expect(steps.findIndex((s) => s.name === STEP_NAME)).toBeGreaterThan(steps.findIndex(earlier));
    };
    order("package-qualification", (s) => (s.run ?? "").includes("package-qualification.ts"));
    order("release-gate-probe", (s) => (s.run ?? "").includes("release-gate-probe.mjs"));
  });

  test("the script exists in the repository the workflows check out", () => {
    expect(existsSync(SCRIPT)).toBe(true);
  });
});

const describePosix = process.platform === "win32" ? describe.skip : describe;

type ShimKind = "clean" | "wrong" | "nonzero" | "missing";

interface StubScenario {
  shim?: ShimKind;
  module?: boolean;
  platform?: boolean;
  aliasPack?: boolean;
  installFails?: boolean;
  /** B1: hand the script a one-segment relative --packed-dir (a directory directly under ROOT). */
  relative?: boolean;
}

interface StubResult {
  status: number | null;
  out: string;
  npmLog: string[];
}

/** Runs the REAL script with a stub npm that only logs its argv and lays down a fake shim. */
function runWithStubNpm(scenario: StubScenario = {}): StubResult {
  const work = mkdtempSync(join(tmpdir(), "octx826-stub-"));
  const relativeDir = scenario.relative ? mkdtempSync(join(ROOT, "octx826-rel-")) : null;
  try {
    const bin = join(work, "bin");
    const packed = relativeDir ?? join(work, "packed");
    const runnerTemp = join(work, "runner-temp");
    const npmLog = join(work, "npm.log");
    mkdirSync(bin);
    mkdirSync(packed, { recursive: true });
    mkdirSync(runnerTemp);
    const version = repoVersion();
    if (scenario.module !== false) writeFileSync(join(packed, `opum-ai-context-${version}.tgz`), "module\n");
    if (scenario.platform !== false) {
      writeFileSync(join(packed, `opum-ai-context-win32-x64-${version}.tgz`), "platform\n");
    }
    const stub = join(bin, "npm");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
if [ "$1" = "pack" ]; then
  shift
  dest=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --pack-destination) dest="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  if [ "$STUB_ALIAS_PACK" = "1" ]; then
    printf 'alias\\n' > "$dest/opum-ai-lore-$STUB_VERSION.tgz"
  fi
  exit 0
fi
if [ "$1" = "install" ]; then
  if [ "$STUB_INSTALL_FAILS" = "1" ]; then
    echo "npm error code ETARGET" >&2
    exit 1
  fi
  mkdir -p "$npm_config_prefix"
  case "$STUB_SHIM" in
    clean)
      printf '#!/usr/bin/env bash\\necho "%s (@opum-ai/context)"\\n' "$STUB_VERSION" > "$npm_config_prefix/lore.cmd"
      chmod +x "$npm_config_prefix/lore.cmd"
      ;;
    wrong)
      printf '#!/usr/bin/env bash\\necho "%s"\\n' "$STUB_VERSION" > "$npm_config_prefix/lore.cmd"
      chmod +x "$npm_config_prefix/lore.cmd"
      ;;
    nonzero)
      printf '#!/usr/bin/env bash\\necho "alias failure" >&2\\nexit 7\\n' > "$npm_config_prefix/lore.cmd"
      chmod +x "$npm_config_prefix/lore.cmd"
      ;;
    missing) ;;
  esac
  exit 0
fi
exit 0
`,
    );
    chmodSync(stub, 0o755);
    writeFileSync(npmLog, "");
    const packedArg = relativeDir === null ? packed : basename(relativeDir);
    const result = spawnSync("bash", [SCRIPT, "--platform", "win32-x64", "--packed-dir", packedArg], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        RUNNER_TEMP: runnerTemp,
        RUNNER_OS: "Windows",
        NPM_LOG: npmLog,
        STUB_VERSION: version,
        STUB_SHIM: scenario.shim ?? "clean",
        STUB_ALIAS_PACK: scenario.aliasPack === false ? "0" : "1",
        STUB_INSTALL_FAILS: scenario.installFails ? "1" : "0",
      },
    });
    return {
      status: result.status,
      out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      npmLog: readFileSync(npmLog, "utf8").split("\n").filter(Boolean),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (relativeDir !== null) rmSync(relativeDir, { recursive: true, force: true });
  }
}

describePosix("OCTX-826: scripts/win32-alias-smoke.sh, executed both ways with a stub npm", () => {
  test("clean leg passes: one global install names alias, module and platform tarballs", () => {
    const r = runWithStubNpm();
    const version = repoVersion();
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      `win32-alias-smoke: lore --version through the installed shim passed: ${version} (@opum-ai/context)`,
    );
    // Exactly two npm calls: the alias pack (with --ignore-scripts) and ONE global install.
    expect(r.npmLog).toHaveLength(2);
    expect(r.npmLog[0]).toMatch(/^pack --ignore-scripts --pack-destination \S+packed \.\/npm\/lore-alias$/);
    const install = r.npmLog[1] ?? "";
    expect(install).toMatch(/^install --global --ignore-scripts /);
    expect(install).toContain(`opum-ai-lore-${version}.tgz`);
    expect(install).toContain(`opum-ai-context-${version}.tgz`);
    expect(install).toContain(`opum-ai-context-win32-x64-${version}.tgz`);
  });

  test("B1: a one-segment relative --packed-dir is prefixed with ./ in the install argv", () => {
    const r = runWithStubNpm({ relative: true });
    const version = repoVersion();
    expect(r.status).toBe(0);
    const install = r.npmLog[1] ?? "";
    expect(install).toContain("./octx826-rel-");
    expect(install).toContain(`/opum-ai-context-${version}.tgz`);
    // Never the bare one-segment shorthand form npm reads as github:<user>/<repo>.
    expect(install).not.toMatch(/ octx826-rel-/);
  });

  test("a broken shim fails the leg with its non-zero exit", () => {
    const r = runWithStubNpm({ shim: "nonzero" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("::error::win32-alias-smoke:");
    expect(r.out).toContain("exited 7");
    expect(r.out).toContain("alias failure");
  });

  test("a missing npm shim fails the leg", () => {
    const r = runWithStubNpm({ shim: "missing" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("installed npm shim is missing");
    expect(r.out).toContain("lore.cmd");
  });

  test("a shim that answers without the alias marker's module name fails the leg", () => {
    const r = runWithStubNpm({ shim: "wrong" });
    const version = repoVersion();
    expect(r.status).toBe(1);
    expect(r.out).toContain(`printed '${version}', expected '${version} (@opum-ai/context)'`);
  });

  test("a missing packed module tarball fails the leg before npm is called", () => {
    const r = runWithStubNpm({ module: false });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the packed module tarball is missing or empty");
    expect(r.npmLog).toEqual([]);
  });

  test("a missing packed platform tarball fails the leg before npm is called", () => {
    const r = runWithStubNpm({ platform: false });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the packed platform tarball is missing or empty");
    expect(r.npmLog).toEqual([]);
  });

  test("a failed npm install fails the leg", () => {
    const r = runWithStubNpm({ installFails: true });
    expect(r.status).toBe(1);
    expect(r.out).toContain("npm error code ETARGET");
  });

  test("an alias pack that did not produce the versioned tarball fails before the install", () => {
    const r = runWithStubNpm({ aliasPack: false });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the alias tarball was not packed at");
    expect(r.npmLog).toHaveLength(1);
    expect(r.npmLog[0]).toMatch(/^pack /);
  });

  test("a non-win32 platform label and missing arguments are refused as usage errors", () => {
    const work = mkdtempSync(join(tmpdir(), "octx826-usage-"));
    try {
      for (const args of [
        ["--platform", "darwin-arm64", "--packed-dir", work],
        ["--platform", "win32-x64"],
        ["--packed-dir", work],
        [],
      ]) {
        const result = spawnSync("bash", [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
        expect(result.status).toBe(2);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

function isolatedNpmEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_config_/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function realNpmLeg(options: { relativePackedDir: boolean }): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const work = mkdtempSync(join(tmpdir(), "octx826-real-"));
  // B1: a one-segment relative --packed-dir must be a real directory directly under the repo root
  // (the npm shorthand test fires only on a single slash with no leading ./ or /).
  const relativeDir = options.relativePackedDir ? mkdtempSync(join(ROOT, "octx826-rel-")) : null;
  try {
    const version = repoVersion();
    const host = `${process.platform}-${process.arch}`;
    const packed = relativeDir ?? join(work, "packed");
    const runnerTemp = join(work, "runner-temp");
    const npmCache = join(work, "npm-cache");
    mkdirSync(packed, { recursive: true });
    mkdirSync(runnerTemp);
    mkdirSync(npmCache);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const env = isolatedNpmEnv({
      npm_config_cache: npmCache,
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
    });

    // The real packed module launcher, packed exactly as the release job packs it.
    const modulePack = spawnSync(npm, ["pack", "--ignore-scripts", "--pack-destination", packed, "."], {
      cwd: ROOT,
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
    expect(modulePack.status).toBe(0);

    // A host platform package whose binary answers --version the way the compiled module
    // binary does under the alias marker (DEC-317 (a10)).
    const platformDir = join(work, "platform", "package");
    mkdirSync(join(platformDir, "bin"), { recursive: true });
    writeFileSync(
      join(platformDir, "package.json"),
      `${JSON.stringify({ name: `@opum-ai/context-${host}`, version }, null, 2)}\n`,
    );
    const binary = join(platformDir, "bin", "opum-context");
    writeFileSync(
      binary,
      "#!/usr/bin/env bash\n" +
        "legacy=0\n" +
        `for arg in "$@"; do\n` +
        `  if [ "$arg" = "${LEGACY_ALIAS_MARKER}" ]; then legacy=1; fi\n` +
        "done\n" +
        `if [ "$legacy" = "1" ]; then echo "${version} (${MODULE_PACKAGE_NAME})"; else echo "${version}"; fi\n`,
    );
    chmodSync(binary, 0o755);
    const platformPack = spawnSync(npm, ["pack", "--ignore-scripts", "--pack-destination", packed, "."], {
      cwd: platformDir,
      encoding: "utf8",
      env,
      timeout: 120_000,
    });
    expect(platformPack.status).toBe(0);

    // The script looks for the platform tarball under its --platform label; on this POSIX host
    // the module resolves the host platform package, so the host tarball carries the label name.
    renameSync(
      join(packed, `opum-ai-context-${host}-${version}.tgz`),
      join(packed, `opum-ai-context-win32-x64-${version}.tgz`),
    );

    const packedArg = relativeDir === null ? packed : basename(relativeDir);
    const result = spawnSync("bash", [SCRIPT, "--platform", "win32-x64", "--packed-dir", packedArg], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...env, RUNNER_TEMP: runnerTemp, RUNNER_OS: "Linux" },
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (relativeDir !== null) rmSync(relativeDir, { recursive: true, force: true });
  }
}

describePosix("OCTX-826: the real npm global install and alias shim on this POSIX host", () => {
  test("clean leg: the packed alias, module and platform tarballs install in one command and the shim runs", () => {
    const version = repoVersion();
    const r = realNpmLeg({ relativePackedDir: false });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      `win32-alias-smoke: lore --version through the installed shim passed: ${version} (${MODULE_PACKAGE_NAME})`,
    );
  });

  test("B1: a one-segment relative --packed-dir is read as a local file, not a GitHub shorthand", () => {
    // npm-package-arg runs the hosted-git check before the file fallback, so
    // `artifacts/opum-ai-context-<X>.tgz` (one slash, no leading ./ or /) parses as
    // `github:artifacts/opum-ai-context-<X>.tgz`: a remote fetch from an account anyone can claim.
    // RED at 5fc1d7b (before the script normalises a relative dir); GREEN once it prefixes `./`.
    const version = repoVersion();
    const r = realNpmLeg({ relativePackedDir: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      `win32-alias-smoke: lore --version through the installed shim passed: ${version} (${MODULE_PACKAGE_NAME})`,
    );
  });
});
