import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildCandidateReceipt,
  candidateFilename,
  deriveWorkflowPath,
  expectedCandidateTarballs,
  sha512Integrity,
  verifyCandidateReceipt,
} from "../scripts/candidate-receipt.mjs";
import { CANDIDATE_IF, RELEASE_ONLY_IF, releaseText, workflowProblems } from "./candidate-workflow-scan";

/**
 * OCTX-883 (DEC-317 Q11 and (a13)): the pack-only candidate. The receipt is proved both ways —
 * the recomputed integrity is accepted and a changed byte refuses — and every workflow rule the
 * candidate contract adds is mutated red beside the clean file.
 */

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const SHA = "a".repeat(40);
const VERSION = "1.0.0";
const RC = "1";
const REF = "refs/heads/release/1.0.0-rc.1";
const WORKFLOW_REF = `opum-ai/opum-context/.github/workflows/release.yml@${REF}`;
const REPOSITORY = "opum-ai/opum-context";

const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "octx883-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A fixture tarball set named as `npm pack` names it; the script hashes bytes, it does not read a tar. */
function fixture({
  version = VERSION,
  rc = RC,
  platforms = PLATFORMS,
}: {
  version?: string;
  rc?: string;
  platforms?: string[];
} = {}) {
  const dir = tmp();
  for (const platform of platforms)
    writeFileSync(join(dir, `opum-ai-context-${platform}-${version}.tgz`), `platform ${platform}`);
  const rcVersion = `${version}-rc.${rc}`;
  for (const [filename, bytes] of [
    [`opum-ai-context-${rcVersion}.tgz`, "rc module"],
    [`opum-ai-context-${version}.tgz`, "final module"],
    [`opum-ai-lore-${rcVersion}.tgz`, "rc alias"],
    [`opum-ai-lore-${version}.tgz`, "final alias"],
  ] as const) {
    writeFileSync(join(dir, filename), bytes);
  }
  return dir;
}

function goodInput(over: Record<string, unknown> = {}) {
  return {
    repository: REPOSITORY,
    workflowRef: WORKFLOW_REF,
    runId: "4242",
    runAttempt: "1",
    ref: REF,
    sha: SHA,
    version: VERSION,
    launcherRc: RC,
    platforms: PLATFORMS.join(" "),
    dir: fixture(),
    ...over,
  };
}

test("the integrity is npm's dist.integrity form and the filename is npm pack's", () => {
  expect(sha512Integrity("abc")).toBe(`sha512-${createHash("sha512").update("abc").digest("base64")}`);
  expect(sha512Integrity("abc")).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
  expect(candidateFilename("@opum-ai/context", "1.0.0-rc.1")).toBe("opum-ai-context-1.0.0-rc.1.tgz");
  expect(candidateFilename("@opum-ai/context-darwin-arm64", "1.0.0")).toBe("opum-ai-context-darwin-arm64-1.0.0.tgz");
});

test("workflow is the FILE PATH, derived from the real-shaped ref; the display name is refused", () => {
  expect(deriveWorkflowPath(WORKFLOW_REF, REPOSITORY)).toBe(".github/workflows/release.yml");
  expect(deriveWorkflowPath(`opum-ai/opum-context/.github/workflows/x.yaml@${REF}`, REPOSITORY)).toBe(
    ".github/workflows/x.yaml",
  );
  // The display name (what GITHUB_WORKFLOW carries) is never a file path and must be refused.
  expect(() => deriveWorkflowPath("Release", REPOSITORY)).toThrow(/does not start with/);
  expect(() => deriveWorkflowPath("opum-ai/opum-context/Release", REPOSITORY)).toThrow(
    /does not name a workflow file path/,
  );
  expect(() => deriveWorkflowPath("opum-ai/opum-context/.github/workflows/release.yml", REPOSITORY)).toThrow(
    /does not name/,
  );
  expect(() => deriveWorkflowPath(`opum-ai/other/.github/workflows/release.yml@${REF}`, REPOSITORY)).toThrow(
    /does not start with/,
  );
  // A nested path is not a workflow file path.
  expect(() =>
    deriveWorkflowPath(`opum-ai/opum-context/.github/workflows/nested/release.yml@${REF}`, REPOSITORY),
  ).toThrow(/does not name/);
});

test("the receipt has exactly the contract's keys, with run_id and run_attempt as JSON numbers", () => {
  const input = goodInput();
  const receipt = buildCandidateReceipt(input);
  expect(Object.keys(receipt)).toEqual(["repository", "workflow", "run_id", "run_attempt", "ref", "sha", "tarballs"]);
  expect(receipt.repository).toBe(REPOSITORY);
  expect(receipt.workflow).toBe(".github/workflows/release.yml");
  expect(receipt.run_id).toBe(4242);
  expect(receipt.run_attempt).toBe(1);
  expect(receipt.ref).toBe(REF);
  expect(receipt.sha).toBe(SHA);
  expect(receipt.tarballs).toHaveLength(10);
  for (const tarball of receipt.tarballs)
    expect(Object.keys(tarball)).toEqual(["name", "version", "filename", "integrity"]);
  // Six platforms at X; the staged launcher and alias at X-rc.N; the carried ones at X.
  const versions = Object.fromEntries(receipt.tarballs.map((tarball) => [tarball.filename, tarball.version]));
  expect(versions["opum-ai-context-linux-x64-1.0.0.tgz"]).toBe("1.0.0");
  expect(versions["opum-ai-context-1.0.0-rc.1.tgz"]).toBe("1.0.0-rc.1");
  expect(versions["opum-ai-context-1.0.0.tgz"]).toBe("1.0.0");
  expect(versions["opum-ai-lore-1.0.0-rc.1.tgz"]).toBe("1.0.0-rc.1");
  expect(versions["opum-ai-lore-1.0.0.tgz"]).toBe("1.0.0");
  expect(JSON.parse(JSON.stringify(receipt))).toEqual(receipt);
});

test("every malformed receipt input refuses, beside the clean case", () => {
  expect(() => buildCandidateReceipt(goodInput())).not.toThrow();
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["repository", { repository: "opum-context" }, /owner\/name/],
    ["empty workflow ref", { workflowRef: "" }, /workflow_ref/],
    ["the display name", { workflowRef: "Release" }, /does not start with/],
    ["run_id zero", { runId: "0" }, /run_id/],
    ["run_id leading zero", { runId: "01" }, /run_id/],
    ["run_id text", { runId: "x" }, /run_id/],
    ["run_attempt zero", { runAttempt: "0" }, /run_attempt/],
    ["run_attempt text", { runAttempt: "x" }, /run_attempt/],
    ["a tag ref", { ref: "refs/tags/v1.0.0-rc.1" }, /tag/],
    ["a pull-request ref", { ref: "refs/pull/1/merge" }, /named branch/],
    ["an empty ref", { ref: "" }, /ref/],
    ["an uppercase sha", { sha: "A".repeat(40) }, /40 lowercase hex/],
    ["a short sha", { sha: "a".repeat(39) }, /40 lowercase hex/],
    ["the placeholder version", { version: "0.0.0" }, /placeholder/],
    ["a prerelease X", { version: "1.0.0-rc.1" }, /stable X\.Y\.Z/],
    ["launcher_rc zero", { launcherRc: "0" }, /positive integer/],
    ["launcher_rc leading zero", { launcherRc: "01" }, /positive integer/],
    ["launcher_rc text", { launcherRc: "x" }, /positive integer/],
    ["no platforms", { platforms: "" }, /platforms is empty/],
    ["a duplicate platform", { platforms: "linux-x64 linux-x64" }, /listed twice/],
    ["a malformed platform", { platforms: "linux/x64" }, /<os>-<cpu>/],
  ];
  for (const [label, change, pattern] of bad) {
    expect(() => buildCandidateReceipt(goodInput(change)), label).toThrow(pattern);
  }
  // A smaller platform set is accepted when the directory matches it (the matrix is the source).
  expect(() =>
    buildCandidateReceipt(goodInput({ platforms: "darwin-arm64", dir: fixture({ platforms: ["darwin-arm64"] }) })),
  ).not.toThrow();
  // A missing tarball, and any extra file, each refuse: the artifact is exactly the ten.
  const missing = fixture();
  rmSync(join(missing, "opum-ai-lore-1.0.0.tgz"));
  expect(() => buildCandidateReceipt(goodInput({ dir: missing }))).toThrow(/does not hold exactly/);
  const extra = fixture();
  writeFileSync(join(extra, "alias-sha512.txt"), "sha512-... dist-npm/opum-ai-context-1.0.0.tgz\n");
  expect(() => buildCandidateReceipt(goodInput({ dir: extra }))).toThrow(/unexpected alias-sha512\.txt/);
});

test("the expected set is deterministic and derives filenames from name and version", () => {
  const set = expectedCandidateTarballs({ version: VERSION, launcherRc: RC, platforms: PLATFORMS });
  expect(set).toHaveLength(10);
  expect(set.slice(0, 6).map((entry) => entry.name)).toEqual(
    PLATFORMS.map((platform) => `@opum-ai/context-${platform}`),
  );
  expect(set[6]).toEqual({
    name: "@opum-ai/context",
    version: "1.0.0-rc.1",
    filename: "opum-ai-context-1.0.0-rc.1.tgz",
  });
  expect(set[7]).toEqual({ name: "@opum-ai/context", version: "1.0.0", filename: "opum-ai-context-1.0.0.tgz" });
  expect(set[8]).toEqual({ name: "@opum-ai/lore", version: "1.0.0-rc.1", filename: "opum-ai-lore-1.0.0-rc.1.tgz" });
  expect(set[9]).toEqual({ name: "@opum-ai/lore", version: "1.0.0", filename: "opum-ai-lore-1.0.0.tgz" });
});

test("the CLI writes the receipt, and a changed byte refuses the verify pass without writing one", () => {
  const dir = fixture();
  const out = join(tmp(), "candidate-receipt.json");
  const args = [
    "--repository",
    REPOSITORY,
    "--workflow-ref",
    WORKFLOW_REF,
    "--run-id",
    "4242",
    "--run-attempt",
    "1",
    "--ref",
    REF,
    "--sha",
    SHA,
    "--version",
    VERSION,
    "--launcher-rc",
    RC,
    "--platforms",
    PLATFORMS.join(" "),
    "--dir",
    dir,
    "--out",
    out,
  ];
  const run = (...extra: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"), ...args, ...extra], {
      encoding: "utf8",
    });
  const ok = run();
  expect(ok.status).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8")).tarballs).toHaveLength(10);
  // The verify mode accepts the receipt's own bytes...
  const verified = spawnSync(
    process.execPath,
    [join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"), "--verify", "--dir", dir, "--receipt", out],
    { encoding: "utf8" },
  );
  expect(verified.status).toBe(0);
  // ...and refuses a file that changed after the receipt was written.
  writeFileSync(join(dir, "opum-ai-context-1.0.0.tgz"), "changed after the receipt");
  expect(() => verifyCandidateReceipt({ dir, receiptPath: out })).toThrow(/not the receipt's/);
  // No --out is usage (2); a malformed input is a refusal (1) with one escaped ::error:: line.
  const noOut = spawnSync(
    process.execPath,
    [join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"), ...args.slice(0, -2)],
    { encoding: "utf8" },
  );
  expect(noOut.status).toBe(2);
  const refusal = spawnSync(
    process.execPath,
    [join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"), ...args.slice(0, 3), "Release", ...args.slice(4)],
    { encoding: "utf8" },
  );
  expect(refusal.status).toBe(1);
  const lines = refusal.stderr.trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("::error::");
});

// --- the workflow: the pack-only mode and the unreachable release path -----------------------------

const inJob = (source: string, header: string, stop: string, change: (job: string) => string) => {
  const start = source.indexOf(`\n  ${header}:\n`);
  const end = source.indexOf(`\n${stop}`, start);
  expect(start, header).toBeGreaterThan(-1);
  expect(end, `${header} ends before ${stop}`).toBeGreaterThan(start);
  const block = source.slice(start, end);
  const mutated = change(block);
  expect(mutated, `${header} mutation did not change the file`).not.toBe(block);
  return source.slice(0, start) + mutated + source.slice(end);
};
/** Mutate the gate job's byte-pinned resolver. */
const inResolver = (change: (block: string) => string) => inJob(releaseText(), "gate", "  setup:", change);
/** Mutate the candidate job, whose slice ends at the next job's comment. */
const inCandidate = (change: (block: string) => string) =>
  inJob(releaseText(), "candidate-receipt", "  # LCLI-738", change);

test("the clean release workflow passes the scanner", () => {
  expect(workflowProblems(releaseText())).toEqual([]);
});

test("the mode input is a release|candidate choice defaulting to release", () => {
  const doc = Bun.YAML.parse(releaseText()) as any;
  expect(doc.on.workflow_dispatch.inputs.mode.type).toBe("choice");
  expect(doc.on.workflow_dispatch.inputs.mode.options).toEqual(["release", "candidate"]);
  expect(doc.on.workflow_dispatch.inputs.mode.default).toBe("release");
});

test("every release-only job is gated on exactly the release mode, and the candidate on exactly candidate", () => {
  const doc = Bun.YAML.parse(releaseText()) as any;
  for (const name of ["stage-plan", "publish"]) {
    expect(doc.jobs[name].if, name).toBe(RELEASE_ONLY_IF);
    expect([doc.jobs[name].needs].flat(), name).toContain("gate");
  }
  expect(doc.jobs["candidate-receipt"].if).toBe(CANDIDATE_IF);
});

test("the candidate job holds no environment, secret, id-token, registry or stage/publish command", () => {
  const doc = Bun.YAML.parse(releaseText()) as any;
  const job = doc.jobs["candidate-receipt"];
  expect(job.permissions).toEqual({ contents: "read" });
  expect(job.environment).toBeUndefined();
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|id-token|NODE_AUTH_TOKEN|NPM_TOKEN/i);
  expect(JSON.stringify(job)).not.toMatch(/registry\.npmjs\.org|npm publish|npm stage/i);
  const uploads = (job.steps as any[]).filter((step) => /actions\/upload-artifact@/.test(String(step.uses ?? "")));
  expect(uploads.map((step) => step.with.name)).toEqual(["candidate-tarballs", "candidate-receipt"]);
  for (const upload of uploads) {
    expect(upload.with["retention-days"]).toBe(45);
    // LCLI-487: every upload in release.yml sets overwrite, so a partial re-run cannot collide
    // with the copy that survived the earlier attempt.
    expect(upload.with.overwrite).toBe(true);
  }
});

test("each candidate rule goes red when its line is mutated", () => {
  const mutations: Array<[string, string, RegExp]> = [
    // the byte-pinned resolver, with a mutant per hole
    ["a deleted exit 1", inResolver((block) => block.replace("            exit 1\n", "")), /byte for byte/],
    ["swapped case labels", inResolver((block) => block.replace(/\brelease\)/, "candidate)")), /byte for byte/],
    ["an appended echo", inResolver((block) => `${block}          echo mutant\n`), /byte for byte/],
    [
      "the mode write removed",
      inResolver((block) => block.replace('          echo "mode=$MODE" >> "$GITHUB_OUTPUT"\n', "")),
      /byte for byte/,
    ],
    // the exact release guard on the staging path
    [
      "the stage-plan guard removed",
      releaseText().replace(
        "    if: ${{ needs.gate.outputs.mode == 'release' && inputs.publish == true }}\n    needs: [gate, setup,",
        "    needs: [gate, setup,",
      ),
      /job stage-plan is not gated on exactly the release mode/,
    ],
    [
      "the publish guard widened to publish-only",
      releaseText().replace(
        "    # OCTX-883: the exact release-mode guard, so a candidate dispatch can never reach this job.\n    if: ${{ needs.gate.outputs.mode == 'release' && inputs.publish == true }}",
        "    # OCTX-883: the exact release-mode guard, so a candidate dispatch can never reach this job.\n    if: ${{ inputs.publish == true }}",
      ),
      /job publish is not gated on exactly the release mode/,
    ],
    [
      "the publish job does not need the gate",
      releaseText().replace("    needs: [gate, package, stage-plan]", "    needs: [package, stage-plan]"),
      /job publish does not need the gate/,
    ],
    // the candidate job's shape
    [
      "the candidate gate removed",
      inCandidate((block) => block.replace(`    if: ${CANDIDATE_IF}\n`, "")),
      /candidate-receipt job is not gated on exactly the candidate mode/,
    ],
    [
      "the candidate gate widened to release",
      inCandidate((block) => block.replace(`    if: ${CANDIDATE_IF}`, `    if: ${RELEASE_ONLY_IF}`)),
      /candidate-receipt job is not gated on exactly the candidate mode/,
    ],
    [
      "an environment on the candidate",
      inCandidate((block) =>
        block.replace(
          "    name: candidate receipt (pack only)\n",
          "    name: candidate receipt (pack only)\n    environment: npm-release\n",
        ),
      ),
      /environment|keys/,
    ],
    [
      "an id-token on the candidate",
      inCandidate((block) =>
        block.replace(
          "    permissions:\n      contents: read\n",
          "    permissions:\n      contents: read\n      id-token: write\n",
        ),
      ),
      /permissions|id-token/,
    ],
    [
      "a registry in the candidate",
      inCandidate((block) =>
        block.replace("  --dir candidate-out \\", "  --dir candidate-out --registry=https://registry.npmjs.org/ \\"),
      ),
      /registry|byte for byte/,
    ],
    [
      "the tarballs artifact renamed",
      inCandidate((block) =>
        block.replace("          name: candidate-tarballs\n", "          name: opum-ai-context-candidate-tarballs\n"),
      ),
      /with: is not exactly/,
    ],
    [
      "the tarball retention lowered",
      inCandidate((block) => block.replace("          retention-days: 45\n", "          retention-days: 7\n")),
      /with: is not exactly/,
    ],
    [
      "the receipt upload removed",
      inCandidate((block) =>
        block.replace(
          "      - name: Upload the candidate receipt\n        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2\n        with:\n          name: candidate-receipt\n          path: candidate-receipt/\n          if-no-files-found: error\n          overwrite: true\n          retention-days: 45\n",
          "",
        ),
      ),
      /live steps|expected exactly 2/,
    ],
    [
      "the re-prove softened with || true",
      inCandidate((block) =>
        block.replace(
          "--receipt candidate-receipt/candidate-receipt.json\n",
          "--receipt candidate-receipt/candidate-receipt.json || true\n",
        ),
      ),
      /byte for byte/,
    ],
    [
      "the script invocation replaced with an echo",
      inCandidate((block) =>
        block.replace("node scripts/candidate-receipt.mjs --verify", "echo scripts/candidate-receipt.mjs --verify"),
      ),
      /byte for byte/,
    ],
    [
      "the collect glob copied an extra file",
      inCandidate((block) => block.replace("cp downloaded/*.tgz candidate-out/", "cp downloaded/* candidate-out/")),
      /byte for byte/,
    ],
  ];
  for (const [label, mutated, pattern] of mutations) {
    const problems = workflowProblems(mutated);
    expect(problems.length, `${label} did not go red`).toBeGreaterThan(0);
    expect(problems.join("\n"), label).toMatch(pattern);
  }
});
