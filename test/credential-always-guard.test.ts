import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { jobLevelAlwaysProblems } from "./release-credential-scan";

/**
 * OCTX-941 (from the OCTX-939 review N1/N5): a job-level `always()` on a credential-bearing job,
 * or on any job it transitively needs, can run on a cancelled run because GitHub re-evaluates a
 * job-level `if:` on cancellation and `always()` stays true. This structural guard refuses it
 * across every `.github/workflows/*.y(a)ml`, while the step-level `always()` evidence uploads stay
 * allowed. Each rule below has a red fixture beside a clean (green) one, and the real tree is
 * scanned too.
 */

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");
const workflow = (jobs: string, top = "") => `name: guard\non: workflow_dispatch\n${top}jobs:\n${jobs}`;

const ENVIRONMENT_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: always()
    steps:
      - run: echo publish
`);

const ID_TOKEN_JOB_ALWAYS = workflow(`  attest:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    if: always()
    steps:
      - run: echo attest
`);

const ID_TOKEN_WORKFLOW_ALWAYS = workflow(
  `  runner:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo runner
`,
  "permissions:\n  contents: read\n  id-token: write\n",
);

const WRITE_ALL_ALWAYS = workflow(
  `  runner:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo runner
`,
  "permissions: write-all\n",
);

const SECRETS_ALWAYS = workflow(`  reader:
    runs-on: ubuntu-latest
    env:
      TOKEN: "\${{ secrets.NPM_TOKEN }}"
    if: always()
    steps:
      - run: echo reader
`);

const DIRECT_NEED_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    needs: [stage-plan]
    steps:
      - run: echo publish
  stage-plan:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo plan
`);

const TRANSITIVE_NEED_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    needs: [middle]
    steps:
      - run: echo publish
  middle:
    runs-on: ubuntu-latest
    needs: [base]
    steps:
      - run: echo middle
  base:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo base
`);

const CREDENTIAL_NO_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    steps:
      - run: echo publish
`);

const STEP_LEVEL_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    steps:
      - name: evidence upload
        if: always()
        run: echo upload
`);

const NEEDED_STEP_LEVEL_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    needs: [helper]
    steps:
      - run: echo publish
  helper:
    runs-on: ubuntu-latest
    steps:
      - if: always()
        run: echo helper
`);

const NON_CREDENTIAL_ALWAYS = workflow(`  helper:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo helper
`);

describe("no credential-bearing job, nor any job it transitively needs, carries job-level always() (OCTX-941 N1/N5)", () => {
  test("the real workflows scan clean, and the sweep read every workflow file", () => {
    const files = readdirSync(WORKFLOWS_DIR)
      .filter((file) => /\.ya?ml$/u.test(file))
      .sort();
    expect(files.length, "the sweep read no workflow files").toBeGreaterThanOrEqual(6);
    const problems = files.flatMap((file) =>
      jobLevelAlwaysProblems(readFileSync(join(WORKFLOWS_DIR, file), "utf8")).map((problem) => `${file}: ${problem}`),
    );
    expect(problems).toEqual([]);
  });

  test("RED: a credential-bearing job with job-level always() is refused whether it is an environment, id-token: write (job or workflow), or a secrets reference", () => {
    const environment = jobLevelAlwaysProblems(ENVIRONMENT_ALWAYS);
    expect(environment).toHaveLength(1);
    expect(environment[0]).toContain("job publish");
    expect(environment[0]).toContain("credential-bearing");
    expect(environment[0]).toContain("always()");

    const idTokenJob = jobLevelAlwaysProblems(ID_TOKEN_JOB_ALWAYS);
    expect(idTokenJob).toHaveLength(1);
    expect(idTokenJob[0]).toContain("job attest");
    expect(idTokenJob[0]).toContain("credential-bearing");

    const idTokenWorkflow = jobLevelAlwaysProblems(ID_TOKEN_WORKFLOW_ALWAYS);
    expect(idTokenWorkflow).toHaveLength(1);
    expect(idTokenWorkflow[0]).toContain("job runner");
    expect(idTokenWorkflow[0]).toContain("credential-bearing");

    const writeAll = jobLevelAlwaysProblems(WRITE_ALL_ALWAYS);
    expect(writeAll).toHaveLength(1);
    expect(writeAll[0]).toContain("job runner");
    expect(writeAll[0]).toContain("credential-bearing");

    const secrets = jobLevelAlwaysProblems(SECRETS_ALWAYS);
    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toContain("job reader");
    expect(secrets[0]).toContain("credential-bearing");
  });

  test("RED: a job a credential-bearing job needs directly or transitively, with job-level always(), is refused", () => {
    const direct = jobLevelAlwaysProblems(DIRECT_NEED_ALWAYS);
    expect(direct).toHaveLength(1);
    expect(direct[0]).toContain("job stage-plan");
    expect(direct[0]).toContain("needed by credential-bearing job publish");

    const transitive = jobLevelAlwaysProblems(TRANSITIVE_NEED_ALWAYS);
    expect(transitive).toHaveLength(1);
    expect(transitive[0]).toContain("job base");
    expect(transitive[0]).toContain("needed by credential-bearing job publish");
  });

  test("RED on the real release.yml: putting always() into candidate-receipt's or publish's job-level if: goes red", () => {
    const real = readFileSync(join(WORKFLOWS_DIR, "release.yml"), "utf8");
    expect(jobLevelAlwaysProblems(real)).toEqual([]);

    const candidate = real.replace(
      "    needs: [gate, setup, package]\n    if: ${{ needs.gate.outputs.mode == 'candidate' }}\n",
      "    needs: [gate, setup, package]\n    if: always()\n",
    );
    expect(candidate, "the candidate-receipt guard was not found in release.yml").not.toBe(real);
    expect(jobLevelAlwaysProblems(candidate).join("\n")).toContain("job candidate-receipt");

    const publish = real.replace(
      "    if: \"!cancelled() && needs.gate.result == 'success' && needs.stage-plan.result == 'success'",
      "    if: \"always() && needs.gate.result == 'success' && needs.stage-plan.result == 'success'",
    );
    expect(publish, "the publish guard was not found in release.yml").not.toBe(real);
    expect(jobLevelAlwaysProblems(publish).join("\n")).toContain("job publish");
  });

  test("GREEN: a credential job without always(), step-level always() uploads, and an unrelated non-credential always() are not refused", () => {
    expect(jobLevelAlwaysProblems(CREDENTIAL_NO_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(STEP_LEVEL_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(NEEDED_STEP_LEVEL_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(NON_CREDENTIAL_ALWAYS)).toEqual([]);
  });
});
