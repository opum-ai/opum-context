import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { credentialJobsIn, jobLevelAlwaysProblems } from "./release-credential-scan";

/**
 * OCTX-941 (from the OCTX-939 review N1/N5; extended by the #125 review B1/N1/N2/N3/N4): a
 * credential-bearing job, or any job it transitively needs, may not carry a disallowed status
 * function in its job-level `if:`. GitHub re-evaluates a job-level `if:` on cancellation:
 * `always()` stays true and a bare `cancelled()` is true, so either can run the job on a cancelled
 * run; `failure()` runs it after an upstream failure. Only `!cancelled()` and `success()` are
 * allowed, matched case-insensitively. This structural guard refuses the rest across every
 * `.github/workflows/*.y(a)ml`, while the step-level `always()` evidence uploads stay allowed.
 * Each rule has a red fixture beside a clean (green) one, and the real tree is scanned and pinned.
 */

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");
const READ_ONLY_PERMISSIONS = "permissions:\n  contents: read\n";
const workflow = (jobs: string, top = READ_ONLY_PERMISSIONS) =>
  `name: guard\non: workflow_dispatch\n${top}jobs:\n${jobs}`;

const ENVIRONMENT_ALWAYS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: always()
    steps:
      - run: echo publish
`);

const ALWAYS_UPPERCASE = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: ALWAYS()
    steps:
      - run: echo publish
`);

const ALWAYS_WRAPPED_SPACED = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: \${{ always ( ) }}
    steps:
      - run: echo publish
`);

const BARE_CANCELLED = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: cancelled() || needs.gate.result == 'success'
    steps:
      - run: echo publish
`);

const FAILURE_GUARD = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: failure()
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

const WRITE_ALL_WORKFLOW_ALWAYS = workflow(
  `  runner:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo runner
`,
  "permissions: write-all\n",
);

const WRITE_ALL_JOB_ALWAYS = workflow(`  runner:
    runs-on: ubuntu-latest
    permissions: write-all
    if: always()
    steps:
      - run: echo runner
`);

const CONTENTS_WRITE_ALWAYS = workflow(`  writer:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    if: always()
    steps:
      - run: echo writer
`);

const PACKAGES_WRITE_ALWAYS = workflow(`  writer:
    runs-on: ubuntu-latest
    permissions:
      packages: write
    if: always()
    steps:
      - run: echo writer
`);

const WORKFLOW_WRITE_INHERITED_ALWAYS = workflow(
  `  runner:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo runner
`,
  "permissions:\n  contents: write\n",
);

const NO_TOP_LEVEL_PERMISSIONS_ALWAYS = workflow(
  `  runner:
    runs-on: ubuntu-latest
    if: always()
    steps:
      - run: echo runner
`,
  "",
);

const SECRETS_ALWAYS = workflow(`  reader:
    runs-on: ubuntu-latest
    env:
      TOKEN: "\${{ secrets.NPM_TOKEN }}"
    if: always()
    steps:
      - run: echo reader
`);

const SECRETS_INHERIT_ALWAYS = workflow(`  caller:
    uses: ./.github/workflows/reusable.yml
    secrets: inherit
    if: always()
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

const ALLOWED_STATUS_FUNCTIONS = workflow(`  publish:
    runs-on: ubuntu-latest
    environment: npm-release
    if: "!CANCELLED() && SUCCESS()"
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

const EXPECTED_CREDENTIAL_JOBS: Record<string, string[]> = {
  "ci.yml": [],
  "main-fast-forward-guard.yml": [],
  // OCTX-865: promote and alias hold environment npm-release, id-token: write and
  // secrets.NPM_STAGE_TOKEN; plan is credential-free (contents/actions read, no secret, no env).
  // OCTX-867: finalize is credential-bearing via contents: write (github.token; no environment,
  // no id-token, no secrets, no npm token).
  "release-promote.yml": ["alias", "finalize", "gate", "promote"],
  "release-verify.yml": ["stage-alias"],
  "release.yml": ["candidate-receipt", "provenance-pre", "publish"],
  "upstream-backlog-watch.yml": ["watch"],
};

describe("no credential-bearing job, nor any job it transitively needs, carries a disallowed job-level status function (OCTX-941 N1/N5, #125 B1/N1/N2/N3/N4)", () => {
  test("the real workflows scan clean, and the credential-job classification is pinned", () => {
    const files = readdirSync(WORKFLOWS_DIR)
      .filter((file) => /\.ya?ml$/u.test(file))
      .sort();
    expect(files.length, "the sweep read no workflow files").toBeGreaterThanOrEqual(6);
    const found = Object.fromEntries(
      files.map((file) => [file, credentialJobsIn(readFileSync(join(WORKFLOWS_DIR, file), "utf8"))]),
    );
    // Pins detection itself: a classification regression must go red, not read clean.
    expect(found).toEqual(EXPECTED_CREDENTIAL_JOBS);
    const problems = files.flatMap((file) =>
      jobLevelAlwaysProblems(readFileSync(join(WORKFLOWS_DIR, file), "utf8")).map((problem) => `${file}: ${problem}`),
    );
    expect(problems).toEqual([]);
  });

  test("RED: a credential-bearing job with a disallowed job-level status function is refused, case-insensitively and with spacing", () => {
    for (const [label, source, expected] of [
      ["environment + always()", ENVIRONMENT_ALWAYS, "always()"],
      ["environment + ALWAYS()", ALWAYS_UPPERCASE, "always()"],
      ["environment + ${{ always ( ) }}", ALWAYS_WRAPPED_SPACED, "always()"],
      ["environment + cancelled()", BARE_CANCELLED, "cancelled()"],
      ["environment + failure()", FAILURE_GUARD, "failure()"],
    ] as const) {
      const problems = jobLevelAlwaysProblems(source);
      expect(problems, label).toHaveLength(1);
      expect(problems[0], label).toContain("job publish");
      expect(problems[0], label).toContain("credential-bearing");
      expect(problems[0], label).toContain(expected);
    }
  });

  test("RED: a job with any write-scoped token, a secrets reference, write-all, or secrets: inherit, plus job-level always(), is refused", () => {
    const idTokenJob = jobLevelAlwaysProblems(ID_TOKEN_JOB_ALWAYS);
    expect(idTokenJob).toHaveLength(1);
    expect(idTokenJob[0]).toContain("job attest");
    expect(idTokenJob[0]).toContain("credential-bearing");

    const idTokenWorkflow = jobLevelAlwaysProblems(ID_TOKEN_WORKFLOW_ALWAYS);
    expect(idTokenWorkflow).toHaveLength(1);
    expect(idTokenWorkflow[0]).toContain("job runner");
    expect(idTokenWorkflow[0]).toContain("credential-bearing");

    const writeAllWorkflow = jobLevelAlwaysProblems(WRITE_ALL_WORKFLOW_ALWAYS);
    expect(writeAllWorkflow).toHaveLength(1);
    expect(writeAllWorkflow[0]).toContain("job runner");

    const writeAllJob = jobLevelAlwaysProblems(WRITE_ALL_JOB_ALWAYS);
    expect(writeAllJob).toHaveLength(1);
    expect(writeAllJob[0]).toContain("job runner");

    const contentsWrite = jobLevelAlwaysProblems(CONTENTS_WRITE_ALWAYS);
    expect(contentsWrite).toHaveLength(1);
    expect(contentsWrite[0]).toContain("job writer");

    const packagesWrite = jobLevelAlwaysProblems(PACKAGES_WRITE_ALWAYS);
    expect(packagesWrite).toHaveLength(1);
    expect(packagesWrite[0]).toContain("job writer");

    const inheritedWrite = jobLevelAlwaysProblems(WORKFLOW_WRITE_INHERITED_ALWAYS);
    expect(inheritedWrite).toHaveLength(1);
    expect(inheritedWrite[0]).toContain("job runner");

    const noTopLevelPermissions = jobLevelAlwaysProblems(NO_TOP_LEVEL_PERMISSIONS_ALWAYS);
    expect(noTopLevelPermissions).toHaveLength(1);
    expect(noTopLevelPermissions[0]).toContain("job runner");

    const secrets = jobLevelAlwaysProblems(SECRETS_ALWAYS);
    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toContain("job reader");
    expect(secrets[0]).toContain("credential-bearing");

    const secretsInherit = jobLevelAlwaysProblems(SECRETS_INHERIT_ALWAYS);
    expect(secretsInherit).toHaveLength(1);
    expect(secretsInherit[0]).toContain("job caller");
    expect(secretsInherit[0]).toContain("credential-bearing");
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

  test("GREEN: !cancelled() and success() (case-insensitive), step-level always() uploads, and an unrelated non-credential always() are not refused", () => {
    expect(jobLevelAlwaysProblems(CREDENTIAL_NO_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(ALLOWED_STATUS_FUNCTIONS)).toEqual([]);
    expect(jobLevelAlwaysProblems(STEP_LEVEL_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(NEEDED_STEP_LEVEL_ALWAYS)).toEqual([]);
    expect(jobLevelAlwaysProblems(NON_CREDENTIAL_ALWAYS)).toEqual([]);
  });
});
