import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
/** release.yml's DEC-331 (a7) preflight, in the secret-free stage-plan job. */
const RELEASE_STEP = "- name: Preflight -- npm-release admits exactly the branch main (OCTX-853, OCTX-870)";
/** release-verify.yml's stage-alias preflight, unchanged by OCTX-870. */
const VERIFY_STEP = "- name: Preflight -- npm-release has a custom deployment branch/tag policy (OCTX-853)";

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

/** The named preflight step alone, from its name to the next sibling step. */
function preflightBlock(job: string, stepName: string): string {
  const at = job.indexOf(stepName);
  expect(at, `the environment-policy preflight ${stepName} is missing`).toBeGreaterThan(-1);
  const rest = job.slice(at);
  const next = rest.search(/\n {6}- (name|uses):/);
  return next === -1 ? rest : rest.slice(0, next);
}

/** The `node -e '…'` predicate, exactly as the shell hands it to node (the verify step's shape). */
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

const text = (result: { stdout: Buffer; stderr: Buffer }) => ({
  out: result.stdout.toString(),
  err: result.stderr.toString(),
});

// ── release-verify.yml's stage-alias preflight (unchanged by OCTX-870) ─────────────────────────
function runVerifyPreflight(step: string, mode: string, stubJson = "") {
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

// ── release.yml's stage-plan preflight (OCTX-870: tightened to exactly the branch main) ───────
interface PlanInput {
  envStatus: number;
  envBody: string;
  brStatus: number;
  brBody: string;
}
function runPlanPreflight(input: PlanInput) {
  const dir = mkdtempSync(join(tmpdir(), "octx870-preflight-"));
  try {
    const gh = join(dir, "gh");
    const calls = join(dir, "calls");
    writeFileSync(
      gh,
      [
        "#!/bin/bash",
        'url="$2"',
        'printf "%s\\n" "$url" >> "$GH_CALLS"',
        'case "$url" in',
        "  */deployment-branch-policies)",
        '    printf "%s" "$FAKE_BR_BODY"',
        '    if [ "$FAKE_BR_STATUS" != "0" ]; then printf "gh: error (HTTP %s)\\n" "$FAKE_BR_STATUS" >&2; exit "$FAKE_BR_STATUS"; fi',
        "    exit 0 ;;",
        "  *)",
        '    printf "%s" "$FAKE_ENV_BODY"',
        '    if [ "$FAKE_ENV_STATUS" != "0" ]; then printf "gh: error (HTTP %s)\\n" "$FAKE_ENV_STATUS" >&2; exit "$FAKE_ENV_STATUS"; fi',
        "    exit 0 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const step = preflightBlock(jobBlock(release, "stage-plan"), RELEASE_STEP);
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", runBlock(step)],
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "opum-ai/opum-context",
        GH_CALLS: calls,
        FAKE_ENV_STATUS: String(input.envStatus),
        FAKE_ENV_BODY: input.envBody,
        FAKE_BR_STATUS: String(input.brStatus),
        FAKE_BR_BODY: input.brBody,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { result, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const policy = () => ({
  name: "npm-release",
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
});
const mainOnly = () => ({ total_count: 1, branch_policies: [{ id: 1, name: "main", type: "branch" }] });

describe("OCTX-853 + OCTX-870: the environment-policy preflight", () => {
  test("stage-plan and stage-alias carry it; the credential job carries none of it", () => {
    const { release, verify } = workflows();
    const plan = jobBlock(release, "stage-plan");
    expect(preflightBlock(plan, RELEASE_STEP)).toContain("deployment-branch-policies");
    // stage-plan is secret-free but may read the environment API.
    expect(plan).toContain("actions: read");
    expect(preflightBlock(plan, RELEASE_STEP)).toContain("GH_TOKEN: ${{ github.token }}");
    // The credential job runs NO repository code and reads no policy: it has no GH_TOKEN at all.
    const publish = jobBlock(release, "publish");
    expect(publish).not.toContain("deployment-branch-policies");
    expect(publish).not.toContain("custom_branch_policies");
    expect(publish).not.toMatch(/github\.token/);
    const alias = jobBlock(verify, "stage-alias");
    expect(alias).toContain("environment: npm-release");
    expect(preflightBlock(alias, VERIFY_STEP)).toContain("custom_branch_policies");
  });

  test("each preflight runs after setup-node, so its node -e predicate runs on the pinned Node", () => {
    const { release, verify } = workflows();
    for (const [name, text, job, stepName] of [
      ["release.yml", release, "stage-plan", RELEASE_STEP],
      ["release-verify.yml", verify, "stage-alias", VERIFY_STEP],
    ] as const) {
      const block = jobBlock(text, job);
      const setupNode = block.indexOf("uses: actions/setup-node@");
      expect(setupNode, `${name}: ${job} has no setup-node step`).toBeGreaterThan(-1);
      expect(block.indexOf(stepName), `${name}: the preflight runs before setup-node`).toBeGreaterThan(setupNode);
    }
  });

  test("the stage-alias predicate is byte-stable and contains no single quote", () => {
    const { verify } = workflows();
    const step = preflightBlock(jobBlock(verify, "stage-alias"), VERIFY_STEP);
    const from = step.indexOf("node -e ");
    const to = step.indexOf('"$policy"', from);
    expect((step.slice(from, to).match(/'/g) ?? []).length).toBe(2);
    expect(predicate(step)).not.toContain("'");
  });

  test("the stage-alias predicate refuses every shape that is not a custom deployment branch/tag policy", () => {
    const { verify } = workflows();
    const snippet = predicate(preflightBlock(jobBlock(verify, "stage-alias"), VERIFY_STEP));
    const dir = mkdtempSync(join(tmpdir(), "octx853-policy-"));
    try {
      const file = join(dir, "environment.json");
      const judge = (value: unknown) => {
        writeFileSync(file, JSON.stringify(value));
        return runNodePredicate(snippet, file);
      };
      for (const value of [null, []] as unknown[]) {
        const result = judge(value);
        expect(result.exitCode, JSON.stringify(value)).toBe(1);
        expect(text(result).err, JSON.stringify(value)).toContain("is not an object");
      }
      const refused = [
        {},
        { protection_rules: [] },
        { protection_rules: [], deployment_branch_policy: null },
        { protection_rules: [{ type: "wait_timer", wait_timer: 30 }] },
        { protection_rules: [{ type: "required_reviewers" }] },
        {
          protection_rules: [{ type: "required_reviewers" }],
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        },
        { deployment_branch_policy: { custom_branch_policies: "true" } },
        { deployment_branch_policy: { custom_branch_policies: 1 } },
      ];
      for (const value of refused) {
        const result = judge(value);
        expect(result.exitCode, JSON.stringify(value)).toBe(1);
        expect(text(result).err, JSON.stringify(value)).toContain("custom_branch_policies: true");
      }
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
      writeFileSync(file, "{ not json");
      const unreadable = runNodePredicate(snippet, file);
      expect(unreadable.exitCode).toBe(1);
      expect(text(unreadable).err).toContain("unreadable policy is not a configured policy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the stage-alias step names an absent environment and an unreadable one, in gh's real stderr shape", () => {
    const { verify } = workflows();
    const step = preflightBlock(jobBlock(verify, "stage-alias"), VERIFY_STEP);
    for (const [mode, cause, status] of [
      ["404", "there is no npm-release environment", "(HTTP 404)"],
      ["403", "cannot read the npm-release environment", "(HTTP 403)"],
    ] as const) {
      const result = runVerifyPreflight(step, mode);
      expect(result.exitCode).toBe(1);
      expect(text(result).out).toContain(cause);
      expect(text(result).out).toContain(status);
    }
    const other = runVerifyPreflight(step, "502");
    expect(other.exitCode).toBe(1);
    expect(text(other).out).toContain("could not read the npm-release environment");
    expect(text(other).out).toContain("HTTP 502");
    const pass = runVerifyPreflight(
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

  test("the stage-plan preflight reads BOTH endpoints and accepts only exactly the branch main", () => {
    const ok = {
      envStatus: 0,
      envBody: JSON.stringify(policy()),
      brStatus: 0,
      brBody: JSON.stringify(mainOnly()),
    };
    const pass = runPlanPreflight(ok);
    expect(pass.result.exitCode, text(pass.result).out + text(pass.result).err).toBe(0);
    expect(text(pass.result).out).toContain("admits exactly the branch main");
    expect(pass.calls).toContain("repos/opum-ai/opum-context/environments/npm-release");
    expect(pass.calls).toContain("repos/opum-ai/opum-context/environments/npm-release/deployment-branch-policies");

    const reds: Array<[string, PlanInput, RegExp]> = [
      ["environment 404", { ...ok, envStatus: 404, envBody: "" }, /there is no npm-release environment/],
      ["environment 403", { ...ok, envStatus: 403, envBody: "" }, /cannot read the npm-release environment/],
      ["environment 502", { ...ok, envStatus: 502, envBody: "" }, /could not read the npm-release environment/],
      ["an unreadable environment body", { ...ok, envBody: "not json" }, /could not read/],
      [
        "no custom policy",
        { ...ok, envBody: JSON.stringify({ name: "npm-release" }) },
        /custom_branch_policies: true and protected_branches: false/,
      ],
      [
        "a null policy",
        { ...ok, envBody: JSON.stringify({ deployment_branch_policy: null }) },
        /custom_branch_policies: true/,
      ],
      [
        "protected branches only",
        {
          ...ok,
          envBody: JSON.stringify({
            deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
          }),
        },
        /custom_branch_policies: true/,
      ],
      [
        "custom_branch_policies the string true",
        {
          ...ok,
          envBody: JSON.stringify({
            deployment_branch_policy: { protected_branches: false, custom_branch_policies: "true" },
          }),
        },
        /custom_branch_policies: true/,
      ],
      [
        "branch policies 404",
        { ...ok, brStatus: 404, brBody: "" },
        /could not read the npm-release deployment branch policies/,
      ],
      [
        "branch policies 403",
        { ...ok, brStatus: 403, brBody: "" },
        /could not read the npm-release deployment branch policies/,
      ],
      ["an unreadable branch list", { ...ok, brBody: "not json" }, /could not read/],
      [
        "an empty list",
        { ...ok, brBody: JSON.stringify({ total_count: 0, branch_policies: [] }) },
        /does not admit exactly the branch main/,
      ],
      [
        "a wildcard",
        { ...ok, brBody: JSON.stringify({ total_count: 1, branch_policies: [{ name: "*", type: "branch" }] }) },
        /does not admit exactly the branch main/,
      ],
      [
        "main and dev",
        {
          ...ok,
          brBody: JSON.stringify({
            total_count: 2,
            branch_policies: [
              { name: "main", type: "branch" },
              { name: "dev", type: "branch" },
            ],
          }),
        },
        /does not admit exactly the branch main/,
      ],
      [
        "a tag policy",
        {
          ...ok,
          brBody: JSON.stringify({
            total_count: 2,
            branch_policies: [
              { name: "main", type: "branch" },
              { name: "v*", type: "tag" },
            ],
          }),
        },
        /does not admit exactly the branch main/,
      ],
      [
        "a tag-type main",
        { ...ok, brBody: JSON.stringify({ total_count: 1, branch_policies: [{ name: "main", type: "tag" }] }) },
        /does not admit exactly the branch main/,
      ],
      [
        "total_count 1 with two entries",
        {
          ...ok,
          brBody: JSON.stringify({
            total_count: 1,
            branch_policies: [
              { name: "main", type: "branch" },
              { name: "dev", type: "branch" },
            ],
          }),
        },
        /does not admit exactly the branch main/,
      ],
      [
        "total_count 2 with one entry",
        { ...ok, brBody: JSON.stringify({ total_count: 2, branch_policies: [{ name: "main", type: "branch" }] }) },
        /does not admit exactly the branch main/,
      ],
      [
        "a missing type",
        { ...ok, brBody: JSON.stringify({ total_count: 1, branch_policies: [{ name: "main" }] }) },
        /does not admit exactly the branch main/,
      ],
    ];
    for (const [label, input, expected] of reds) {
      const result = runPlanPreflight(input);
      expect(result.result.exitCode, label).toBe(1);
      expect(text(result.result).out + text(result.result).err, label).toMatch(expected);
    }
  });
});
