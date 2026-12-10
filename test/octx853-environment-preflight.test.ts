import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const STEP_NAME = "- name: Preflight -- npm-release has a custom deployment branch/tag policy (OCTX-853)";

const workflows = () => ({
  release: readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8"),
  verify: readFileSync(join(ROOT, ".github/workflows/release-verify.yml"), "utf8"),
});

/** One top-level job, from its `  <name>:` heading to the next one. */
function jobBlock(text: string, job: string): string {
  const start = text.indexOf(`\n  ${job}:\n`);
  expect(start, `no job ${job}`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const next = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The preflight step alone, from its name to the next sibling step. */
function preflightBlock(job: string): string {
  const at = job.indexOf(STEP_NAME);
  expect(at, "the environment-policy preflight is missing").toBeGreaterThan(-1);
  const rest = job.slice(at);
  const next = rest.search(/\n {6}- (name|uses):/);
  return next === -1 ? rest : rest.slice(0, next);
}

/** The `node -e '…'` predicate, exactly as the shell hands it to node. */
function predicate(step: string): string {
  const start = step.indexOf("node -e '");
  expect(start, "the preflight carries no node -e predicate").toBeGreaterThan(-1);
  const from = start + "node -e '".length;
  const end = step.indexOf('\' "$policy"', from);
  expect(end, 'the preflight predicate is not closed by a lone \' before "$policy"').toBeGreaterThan(-1);
  return step.slice(from, end);
}

/** The step's `run:` block, dedented one level, so bash can execute it verbatim. */
function runBlock(step: string): string {
  const marker = "        run: |\n";
  const at = step.indexOf(marker);
  expect(at, "the preflight has no run block").toBeGreaterThan(-1);
  const lines = step.slice(at + marker.length).split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      out.push("");
      continue;
    }
    if (!line.startsWith("          ")) break;
    out.push(line.slice(10));
  }
  return out.join("\n");
}

function runNodePredicate(snippet: string, file: string) {
  return Bun.spawnSync({ cmd: [Bun.which("node") ?? "node", "-e", snippet, file], stdout: "pipe", stderr: "pipe" });
}

function runPreflight(step: string, mode: string, stubJson = "") {
  const dir = mkdtempSync(join(tmpdir(), "octx853-"));
  try {
    const gh = join(dir, "gh");
    writeFileSync(
      gh,
      [
        "#!/bin/bash",
        'case "$STUB_MODE" in',
        "  404) printf 'gh: Not Found (HTTP 404)\\n' >&2; exit 1 ;;",
        "  403) printf 'gh: Forbidden (HTTP 403)\\n' >&2; exit 1 ;;",
        "  502) printf 'gh: Server Error (HTTP 502)\\n' >&2; exit 1 ;;",
        '  ok) printf "%s\\n" "$STUB_JSON"; exit 0 ;;',
        "  *) printf 'gh: unexpected stub mode %s\\n' \"$STUB_MODE\" >&2; exit 9 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
    return Bun.spawnSync({
      cmd: ["bash", "-c", runBlock(step)],
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "opum-ai/opum-context",
        STUB_MODE: mode,
        STUB_JSON: stubJson,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const text = (result: { stdout: Buffer; stderr: Buffer }) => ({
  out: result.stdout.toString(),
  err: result.stderr.toString(),
});

describe("OCTX-853: the environment-policy preflight", () => {
  test("every credentialed release job carries it, and no credential is read before it", async () => {
    const { release, verify } = workflows();
    for (const [name, text, job] of [
      ["release.yml", release, "publish"],
      ["release-verify.yml", verify, "stage-alias"],
    ] as const) {
      const block = jobBlock(text, job);
      expect(block, `${name}: ${job} does not hold npm-release`).toContain("environment: npm-release");
      const step = preflightBlock(block);
      // The whole job before the preflight: no secret and no job token may be read.
      const before = block.slice(0, block.indexOf(STEP_NAME));
      expect(before, `${name}: a credential is read before the preflight`).not.toMatch(/secrets\.|github\.token/);
      // The read is the job token, and the job may read the environment API.
      expect(step).toContain("GH_TOKEN: ${{ github.token }}");
      expect(block).toContain("actions: read");
    }
  });

  test("the preflight runs after setup-node, so its node -e predicate runs on the pinned Node", async () => {
    const { release, verify } = workflows();
    for (const [name, text, job] of [
      ["release.yml", release, "publish"],
      ["release-verify.yml", verify, "stage-alias"],
    ] as const) {
      const block = jobBlock(text, job);
      const setupNode = block.indexOf("uses: actions/setup-node@");
      expect(setupNode, `${name}: ${job} has no setup-node step`).toBeGreaterThan(-1);
      expect(block.indexOf(STEP_NAME), `${name}: the preflight runs before setup-node`).toBeGreaterThan(setupNode);
    }
  });

  test("the two predicates are byte-identical and contain no single quote", async () => {
    const { release, verify } = workflows();
    const a = predicate(preflightBlock(jobBlock(release, "publish")));
    const b = predicate(preflightBlock(jobBlock(verify, "stage-alias")));
    // A single quote inside a single-quoted node -e breaks the shell call; count the
    // delimiters themselves and nothing else, so a later wording edit cannot slip one in.
    for (const [name, step] of [
      ["publish", preflightBlock(jobBlock(release, "publish"))],
      ["stage-alias", preflightBlock(jobBlock(verify, "stage-alias"))],
    ] as const) {
      const from = step.indexOf("node -e ");
      const to = step.indexOf('"$policy"', from);
      expect((step.slice(from, to).match(/'/g) ?? []).length, `${name}: a stray single quote`).toBe(2);
    }
    expect(a).toBe(b);
    expect(a).not.toContain("'");
  });

  test("the predicate refuses every shape that is not a custom deployment branch/tag policy", () => {
    const { release } = workflows();
    const snippet = predicate(preflightBlock(jobBlock(release, "publish")));
    const dir = mkdtempSync(join(tmpdir(), "octx853-policy-"));
    try {
      const file = join(dir, "environment.json");
      const judge = (value: unknown) => {
        writeFileSync(file, JSON.stringify(value));
        return runNodePredicate(snippet, file);
      };
      const notAnObject = [null, []];
      for (const value of notAnObject) {
        const result = judge(value);
        const { err } = text(result);
        expect(result.exitCode, JSON.stringify(value)).toBe(1);
        expect(err, JSON.stringify(value)).toContain("is not an object");
      }
      const refused = [
        {},
        { protection_rules: [] },
        { protection_rules: [], deployment_branch_policy: null },
        // A wait timer alone does not restrict which ref may deploy.
        { protection_rules: [{ type: "wait_timer", wait_timer: 30 }] },
        // Required reviewers alone do not either.
        { protection_rules: [{ type: "required_reviewers" }] },
        // Protected branches only is not the tag restriction DEC-331 (a1)(3) configures.
        {
          protection_rules: [{ type: "required_reviewers" }],
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        },
        // Only the BOOLEAN true is the policy: a string or a number that a loose test would
        // read as "on" is what GitHub does not store, so it must refuse.
        { deployment_branch_policy: { custom_branch_policies: "true" } },
        { deployment_branch_policy: { custom_branch_policies: 1 } },
      ];
      for (const value of refused) {
        const result = judge(value);
        const { err } = text(result);
        expect(result.exitCode, JSON.stringify(value)).toBe(1);
        expect(err, JSON.stringify(value)).toContain("custom_branch_policies: true");
      }
      // Positive controls: the configured tag restriction, with and without reviewers.
      for (const value of [
        { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
        {
          protection_rules: [{ type: "required_reviewers" }],
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        },
      ]) {
        const result = judge(value);
        expect(result.exitCode, JSON.stringify(value)).toBe(0);
        expect(text(result).out).toContain("custom deployment branch/tag policy");
      }
      expect(
        text(
          judge({
            protection_rules: [{ type: "required_reviewers" }],
            deployment_branch_policy: { custom_branch_policies: true },
          }),
        ).out,
      ).toContain("1 protection rule(s)");
      // An unreadable answer is a refusal, never a pass.
      writeFileSync(file, "{ not json");
      const unreadable = runNodePredicate(snippet, file);
      expect(unreadable.exitCode).toBe(1);
      expect(text(unreadable).err).toContain("unreadable policy is not a configured policy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the step names an absent environment and an unreadable one, in gh's real stderr shape", async () => {
    const { release } = workflows();
    const step = preflightBlock(jobBlock(release, "publish"));
    for (const [mode, cause, status] of [
      ["404", "there is no npm-release environment", "(HTTP 404)"],
      ["403", "cannot read the npm-release environment", "(HTTP 403)"],
    ] as const) {
      const result = runPreflight(step, mode);
      // gh's own stderr goes to the step's error file; the ::error:: annotation the runner
      // reads is on stdout, so that is where the refusal must be.
      const { out } = text(result);
      expect(result.exitCode).toBe(1);
      expect(out).toContain(cause);
      expect(out).toContain(status);
    }
    const other = runPreflight(step, "502");
    expect(other.exitCode).toBe(1);
    expect(text(other).out).toContain("could not read the npm-release environment");
    expect(text(other).out).toContain("HTTP 502");

    // Positive control: a policy with custom_branch_policies true passes the same step.
    const pass = runPreflight(
      step,
      "ok",
      JSON.stringify({
        protection_rules: [{ type: "required_reviewers" }],
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      }),
    );
    expect(pass.exitCode).toBe(0);
    expect(text(pass).out).toContain("custom deployment branch/tag policy");
  });
});
