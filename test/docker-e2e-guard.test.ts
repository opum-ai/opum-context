/**
 * Pins the host-safety boundary around docker/e2e/run-e2e.sh.
 *
 * The real Docker job can only exercise the branch where the container guard passes. This
 * host-side test covers the opposite branch without requiring Docker or entering the harness.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "docker", "e2e", "run-e2e.sh");
const DOCKERFILE = join(ROOT, "docker", "e2e", "Dockerfile");

function guardPathFragment(path: string): string {
  // Git Bash can render the Windows user-profile directory through its 8.3 alias
  // (for example RUNNER~1) while Node returns the long form. The unique temp leaf
  // remains stable and still proves that the guard names the offending checkout.
  return process.platform === "win32" ? basename(path) : path;
}

describe("docker E2E container-only guard (LORE-272)", () => {
  test("a host invocation fails before writing and prints the supported Docker command", () => {
    const cwd = mkdtempSync(join(tmpdir(), "lore-e2e-host-guard-"));
    try {
      const env = { ...process.env };
      delete env.LORE_E2E_CONTAINER;
      const proc = Bun.spawnSync(["bash", SCRIPT], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(proc.exitCode).toBe(1);
      expect(proc.stdout.toString("utf8")).toBe("");
      expect(proc.stderr.toString("utf8")).toContain(
        "docker compose -f docker/e2e/docker-compose.yml up --build --exit-code-from e2e",
      );
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a spoofed container marker cannot make a caller-owned Git checkout the E2E workspace", () => {
    const cwd = mkdtempSync(join(tmpdir(), "lore-e2e-git-guard-"));
    try {
      const initialized = Bun.spawnSync(["git", "init", "-q", cwd], { stderr: "pipe" });
      expect(initialized.exitCode).toBe(0);
      const configPath = join(cwd, ".git", "config");
      const before = readFileSync(configPath, "utf8");
      const proc = Bun.spawnSync(["bash", SCRIPT], {
        cwd,
        env: { ...process.env, LORE_E2E_CONTAINER: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(proc.exitCode).toBe(1);
      expect(proc.stdout.toString("utf8")).toBe("");
      expect(proc.stderr.toString("utf8")).toContain(guardPathFragment(cwd));
      expect(proc.stderr.toString("utf8")).toContain("empty disposable /workspace workspace");
      expect(readFileSync(configPath, "utf8")).toBe(before);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("the script guard and its Dockerfile signal remain structurally coupled", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const dockerfile = readFileSync(DOCKERFILE, "utf8");

    expect(script).toContain('E2E_WORKSPACE="/workspace"');
    expect(script).toContain('find "$E2E_START_DIR" -mindepth 1 -maxdepth 1 -print -quit');
    expect(script).toContain('git -C "$E2E_START_DIR" rev-parse --is-inside-work-tree');
    expect(script).toContain("must run inside its Docker e2e container");
    expect(script).not.toMatch(/git config user\.(?:name|email)/);
    expect(script).toContain('export GIT_AUTHOR_NAME="lore e2e"');
    expect(script).toContain("E2E identity was not persisted in the workspace Git config");
    expect(dockerfile).toMatch(/^ENV LORE_E2E_CONTAINER=1$/m);
  });
});

describe("docker E2E nested-checkout accounting (LORE-273)", () => {
  test("a missing nested project makes the git-status child fail", () => {
    const missing = join(tmpdir(), "lore-e2e-project-that-does-not-exist");
    const proc = Bun.spawnSync(
      ["bash", "-c", 'cd "$1" && [ -z "$(git status --porcelain -- backlog/)" ]', "bash", missing],
      { stdout: "pipe", stderr: "pipe" },
    );

    expect(proc.exitCode).not.toBe(0);
  });

  test("both nested-project commands report through step accounting", () => {
    const script = readFileSync(SCRIPT, "utf8");

    expect(script).toContain('step "AC4: configure backlog inside the nested project dir" 0');
    expect(script).toContain(
      'step "AC4: git status is clean under the nested project\'s backlog/ after the sweep (no double-prefix pathspec miss)" 0',
    );
  });
});

describe("docker E2E helper library is actually shipped into the image (LCLI-360)", () => {
  /**
   * `run-e2e.sh` sources its assertion helpers from `lib/steps.sh` RELATIVE TO ITSELF. The
   * Dockerfile copies the script to `/usr/local/bin/`, so the library has to be copied beside it —
   * existing in the build context is not enough. It was not, on the first push of the extraction,
   * and the harness died at startup before a single case ran.
   *
   * That branch cannot be exercised on a host: the LORE-269 container guard fires first, by design,
   * before the source line is reached. So the coupling is pinned statically here instead — the same
   * shape as the existing "guard and Dockerfile signal remain structurally coupled" test above.
   */
  const STEPS_LIB = join(ROOT, "docker", "e2e", "lib", "steps.sh");

  test("the helper library exists and defines every helper run-e2e.sh calls", () => {
    const lib = readFileSync(STEPS_LIB, "utf8");
    for (const fn of ["log", "record", "step", "step_json", "step_fail", "check", "tally", "critical"]) {
      expect(lib).toContain(`${fn}(`);
    }
    // ...and run-e2e.sh no longer defines them itself, so there is one definition, not a fork.
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).not.toMatch(/^step_fail\(\) \{/m);
    expect(script).toContain("/lib/steps.sh");
  });

  test("the Dockerfile copies lib/ beside the script it is sourced from", () => {
    const dockerfile = readFileSync(DOCKERFILE, "utf8");
    const scriptDest = dockerfile.match(/COPY[^\n]*docker\/e2e\/run-e2e\.sh\s+(\S+)/)?.[1];
    const libDest = dockerfile.match(/COPY[^\n]*docker\/e2e\/lib\s+(\S+)/)?.[1];
    expect(scriptDest).toBeDefined();
    expect(libDest).toBeDefined();
    // `dirname "$scriptDest"/lib` must equal `libDest`, or the source resolves to nothing.
    const scriptDir = (scriptDest as string).replace(/\/[^/]+$/, "");
    expect(libDest).toBe(`${scriptDir}/lib`);
  });

  test("run-e2e.sh fails closed when the library is unreadable, rather than running zero assertions", () => {
    // `set -uo pipefail` omits -e, so a bare failed `.` would print one error and continue with
    // every helper undefined -- a green-looking tally over nothing. The script must refuse instead.
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toMatch(/if \[ ! -r "\$E2E_LIB" \]; then/);
    expect(script).toContain("refusing to run a suite that would assert nothing");
  });

  test("the run asserts a non-vacuity floor, and the floor lives where the selftest can exercise it", () => {
    // A suite that runs FEWER cases than it should fails GREEN: `$FAIL -gt 0` is false when
    // nothing ran. The floor is the only thing that catches that, so it must exist AND be
    // reachable by the selftest -- a guard nobody can exercise is a guard nobody has seen work.
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain("MIN_EXPECTED_CASES");
    expect(script).toMatch(/assert_non_vacuous "\$MIN_EXPECTED_CASES" \|\| exit 1/);
    // Defined in the sourceable library, not inline, so selftest.sh can drive it without Docker.
    expect(readFileSync(STEPS_LIB, "utf8")).toContain("assert_non_vacuous()");
    expect(readFileSync(join(ROOT, "docker", "e2e", "selftest.sh"), "utf8")).toContain("assert_non_vacuous");
  });

  test("the selftest stays a GATE when a case is appended below everything (LCLI-533)", () => {
    // The defect: selftest.sh's tail was `[ "$SELF_FAIL" -eq 0 ] || exit 1` -- a CONDITIONAL exit
    // that calls exit only when SELF_FAIL is already nonzero at that line. With SELF_FAIL at 0,
    // nothing exits, execution falls off the end, and the status becomes whatever ran last. A case
    // appended below therefore ran, could fail, was never counted, and the script exited 0.
    //
    // Proven the same way the defect was found: copy the script, append a deliberately-failing
    // probe at the TRUE end of the file, and require the exit code to flip.
    const dir = mkdtempSync(join(tmpdir(), "lore-selftest-gate-"));
    try {
      mkdirSync(join(dir, "lib"), { recursive: true });
      copyFileSync(join(ROOT, "docker", "e2e", "lib", "steps.sh"), join(dir, "lib", "steps.sh"));
      const copied = join(dir, "selftest.sh");
      copyFileSync(join(ROOT, "docker", "e2e", "selftest.sh"), copied);

      // Both directions, as two separate measurements: a gate proven only to reject could be one
      // that always rejects, and the clean run is what rules that out.
      const clean = spawnSync("bash", [copied], { encoding: "utf8" });
      expect({ where: "clean", status: clean.status }).toEqual({ where: "clean", status: 0 });
      expect(clean.stdout).toContain(" 0 bad ");

      appendFileSync(copied, '\nexpect pass "deliberately wrong expectation" -- false\n');
      const appended = spawnSync("bash", [copied], { encoding: "utf8" });
      expect({ where: "appended", status: appended.status }).toEqual({ where: "appended", status: 1 });
      // ...and it is COUNTED, not merely fatal: the old summary read "0 bad" while a named failure
      // printed underneath it, which is how this survived being looked at.
      expect(appended.stdout).toContain(" 1 bad ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the selftest exists, is wired into CI, and runs before the container build", () => {
    const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const selftestAt = workflow.indexOf("docker/e2e/selftest.sh");
    const harnessAt = workflow.indexOf("docker/e2e/docker-compose.yml up --build");
    expect(selftestAt).toBeGreaterThan(-1);
    expect(harnessAt).toBeGreaterThan(-1);
    // Ordering is deliberate: a broken assertion helper invalidates every case in the harness, and
    // the selftest costs seconds against the harness's minutes, so it must fail first and fast.
    expect(selftestAt).toBeLessThan(harnessAt);
  });
});

// ── LCLI-688: the Phase-17 schema set is derived from the CLI, not a literal ──────────────

describe("docker E2E derives its expected schema set from the CLI (LCLI-688)", () => {
  test("no literal built-in slug list or full-profile count survives in the harness", () => {
    // The defect: a literal slug list, a hard-coded count and a literal path list reddened the
    // REQUIRED `docker e2e harness (real lore + backlog binaries)` context on every new built-in type
    // until the harness was hand-edited -- LCLI-687's Standard type moved the count, the AC3 path
    // list AND the four slug loops.
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).not.toMatch(/for T in epic arc/);
    expect(script).not.toContain(".data.count == 11");
    // ...and what must be there instead. The non-vacuity guard matters as much as the derivation:
    // a derivation that read nothing must FAIL, not let every loop below pass with zero iterations.
    expect(script).toContain("SCHEMA_SLUGS=()");
    expect(script).toContain('check "the schema set was derived from the CLI (non-empty)"');
    expect(script).toContain('"$SCHEMA_COUNT"');
    expect(script).toContain("LCLI299_EXPECTED_PATHS");
  });

  test("POSITIVE CONTROL: a profile with an ADDED type moves the set the harness reads, with no edit", () => {
    // The harness derives from `.data.files[].path` of a real `lore schema export`. This control
    // runs that export over a bundle whose profile declares one MORE type, and shows the extra
    // type's schema appear in that data -- so a new built-in type moves the Phase-17 count/coverage
    // assertions with no run-e2e.sh edit. `lore types` would NOT do the job: a deprecated alias
    // owns a schema file it does not name (Story -> Arc, LCLI-553), which is why the export is read.
    const dir = mkdtempSync(join(tmpdir(), "lcli-688-"));
    try {
      mkdirSync(join(dir, ".opum/context"), { recursive: true });
      const profileText = (types: readonly string[]): string =>
        `[profile]\nname = "custom"\nokf_version = "0.2"\n\n[base.fields]\ntype = { required = true }\n\n${types
          .map((t) => `[[types]]\nname = "${t}"\nfields = { title = {} }\n`)
          .join("\n")}`;
      const exportedNames = (types: readonly string[]): string[] => {
        writeFileSync(join(dir, ".opum/context", "profile.toml"), profileText(types));
        rmSync(join(dir, ".opum/context", "derived-probe"), { recursive: true, force: true });
        const run = spawnSync(
          "bun",
          ["run", join(ROOT, "src", "cli.ts"), "schema", "export", "--out", ".opum/context/derived-probe", "--json"],
          { cwd: dir, encoding: "utf8" },
        );
        expect(run.status).toBe(0);
        const envelope = JSON.parse(run.stdout) as { data: { files: Array<{ path: string }> } };
        return envelope.data.files.map((f) => basename(f.path)).sort();
      };
      expect(exportedNames(["Reference"])).toEqual(["reference.schema.json"]);
      // The added type IS in the data the harness reads, so no literal needed editing.
      expect(exportedNames(["Reference", "QA Plan"])).toEqual(["qa-plan.schema.json", "reference.schema.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
