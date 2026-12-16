import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  buildCandidateReceipt,
  candidateFilename,
  deriveWorkflowPath,
  expectedCandidateTarballs,
  sha512Integrity,
  verifyCandidateReceipt,
} from "../scripts/candidate-receipt.mjs";
import { CANDIDATE_IF, PUBLISH_IF, releaseText, STAGE_PLAN_IF, workflowProblems } from "./candidate-workflow-scan";

/**
 * OCTX-883 (DEC-317 Q11 and (a13)): the pack-only candidate. The receipt is proved both ways —
 * the recomputed integrity is accepted and a changed byte refuses — and every workflow rule the
 * candidate contract adds is mutated red beside the clean file.
 */

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const SHA = "a".repeat(40);
const VERSION = "1.0.0";
const ATTESTATION = "1234567890";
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

/** A REAL gzipped ustar tarball carrying one `package/package.json` member (review B1). */
function tarMember(name: string, body: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write("0000000\0", 108, "utf8");
  header.write("0000000\0", 116, "utf8");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  header.write("00000000000\0", 136, "utf8");
  header.write("        ", 148, "utf8"); // checksum placeholder
  header.write("0", 156, "utf8"); // regular file
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

/**
 * A real gzipped ustar tarball with the manifest; `extra` adds one more regular file under
 * `package/`, which keeps the manifest identical while the tarball's bytes differ (OCTX-907
 * item 4: the valid-bytes case must reach the receipt-vs-bytes refusal, not a parse refusal).
 */
function packed(name: string, version: string, extra?: { name: string; body: string }): Buffer {
  return gzipSync(
    Buffer.concat([
      tarMember("package/package.json", Buffer.from(JSON.stringify({ name, version }))),
      ...(extra ? [tarMember(extra.name, Buffer.from(extra.body))] : []),
      Buffer.alloc(1024),
    ]),
  );
}

/** A fixture set named as `npm pack` names it, each tarball carrying its own real manifest. */
function fixture({ version = VERSION, platforms = PLATFORMS }: { version?: string; platforms?: string[] } = {}) {
  const dir = tmp();
  for (const platform of platforms) {
    writeFileSync(
      join(dir, `opum-ai-context-${platform}-${version}.tgz`),
      packed(`@opum-ai/context-${platform}`, version),
    );
  }
  writeFileSync(join(dir, `opum-ai-context-${version}.tgz`), packed("@opum-ai/context", version));
  writeFileSync(join(dir, `opum-ai-lore-${version}.tgz`), packed("@opum-ai/lore", version));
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
    rc: "1",
    version: VERSION,
    attestationId: ATTESTATION,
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
  // The repository prefix is ANCHORED: a foreign owner or an extra segment between it and
  // .github/ is a different workflow and refuses (DEC-317 a13 item 2; cross-repo alignment).
  expect(() =>
    deriveWorkflowPath(`opum-ai/opum-context/extra/.github/workflows/release.yml@${REF}`, REPOSITORY),
  ).toThrow(/does not name/);
  expect(() =>
    deriveWorkflowPath(`opum-ai/opum-context-evil/.github/workflows/release.yml@${REF}`, REPOSITORY),
  ).toThrow(/does not start with/);
  // N6: a missing GITHUB_REPOSITORY refuses too, as does a lookalike owner on the other side.
  expect(() => deriveWorkflowPath(WORKFLOW_REF, "")).toThrow(/does not start with|repository/);
  expect(() => deriveWorkflowPath(`evil/opum-context/.github/workflows/release.yml@${REF}`, REPOSITORY)).toThrow(
    /does not start with/,
  );
  expect(() => buildCandidateReceipt(goodInput({ repository: "" }))).toThrow(/repository/);
});

test("the receipt has exactly the contract's keys, with run_id and run_attempt as JSON numbers", () => {
  const input = goodInput();
  const receipt = buildCandidateReceipt(input);
  expect(Object.keys(receipt)).toEqual([
    "repository",
    "workflow",
    "run_id",
    "run_attempt",
    "ref",
    "sha",
    "rc",
    "tarballs",
  ]);
  expect(receipt.repository).toBe(REPOSITORY);
  expect(receipt.workflow).toBe(".github/workflows/release.yml");
  expect(receipt.run_id).toBe(4242);
  expect(receipt.run_attempt).toBe(1);
  expect(receipt.ref).toBe(REF);
  expect(receipt.sha).toBe(SHA);
  // DEC-317 (a13) Q1 execution ruling: the receipt carries N as `rc`, a number, never a package
  // version.
  expect(receipt.rc).toBe(1);
  expect(typeof receipt.rc).toBe("number");
  expect(receipt.tarballs).toHaveLength(8);
  for (const tarball of receipt.tarballs) {
    expect(Object.keys(tarball)).toEqual(["name", "version", "filename", "integrity", "attestation_id"]);
    expect(tarball.attestation_id).toBe(ATTESTATION);
  }
  // DEC-317 (a13) Q1: the qualifying candidate packs EVERY package at X — the launcher and the
  // alias included — so no entry carries an rc version.
  for (const tarball of receipt.tarballs) expect(tarball.version).toBe("1.0.0");
  expect(receipt.tarballs.map((tarball) => tarball.filename).sort()).toEqual([
    "opum-ai-context-1.0.0.tgz",
    "opum-ai-context-darwin-arm64-1.0.0.tgz",
    "opum-ai-context-darwin-x64-1.0.0.tgz",
    "opum-ai-context-linux-arm64-1.0.0.tgz",
    "opum-ai-context-linux-x64-1.0.0.tgz",
    "opum-ai-context-win32-arm64-1.0.0.tgz",
    "opum-ai-context-win32-x64-1.0.0.tgz",
    "opum-ai-lore-1.0.0.tgz",
  ]);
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
    ["rc zero", { rc: "0" }, /rc/],
    ["rc leading zero", { rc: "01" }, /rc/],
    ["rc text", { rc: "x" }, /rc/],
    ["a missing rc", { rc: undefined }, /rc/],
    ["an empty attestation id", { attestationId: "" }, /attestation_id/],
    ["a malformed attestation id", { attestationId: "bad id" }, /attestation id/],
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
  // A missing tarball, and any extra file, each refuse: the artifact is exactly the eight.
  const missing = fixture();
  rmSync(join(missing, "opum-ai-lore-1.0.0.tgz"));
  expect(() => buildCandidateReceipt(goodInput({ dir: missing }))).toThrow(/does not hold exactly/);
  const extra = fixture();
  writeFileSync(join(extra, "alias-sha512.txt"), "sha512-... dist-npm/opum-ai-context-1.0.0.tgz\n");
  expect(() => buildCandidateReceipt(goodInput({ dir: extra }))).toThrow(/unexpected alias-sha512\.txt/);
});

test("the receipt reads name AND version from each tarball's package.json (review B1)", () => {
  // An rc manifest inside an X-named file is a different artifact and refuses.
  const rc = fixture();
  writeFileSync(join(rc, "opum-ai-context-1.0.0.tgz"), packed("@opum-ai/context", "1.0.0-rc.1"));
  expect(() => buildCandidateReceipt(goodInput({ dir: rc }))).toThrow(
    /carries .*1\.0\.0-rc\.1.*not @opum-ai\/context@1\.0\.0/,
  );
  // A wrong name refuses.
  const wrong = fixture();
  writeFileSync(join(wrong, "opum-ai-lore-1.0.0.tgz"), packed("@opum-ai/context", "1.0.0"));
  expect(() => buildCandidateReceipt(goodInput({ dir: wrong }))).toThrow(
    /carries .*@opum-ai\/context.*not @opum-ai\/lore@1\.0\.0/,
  );
  // The alias row on its own, with a wrong version, refuses.
  const alias = fixture();
  writeFileSync(join(alias, "opum-ai-lore-1.0.0.tgz"), packed("@opum-ai/lore", "0.9.9"));
  expect(() => buildCandidateReceipt(goodInput({ dir: alias }))).toThrow(/0\.9\.9/);
  // No manifest, and a non-gzip file, each refuse.
  const empty = fixture();
  writeFileSync(join(empty, "opum-ai-context-1.0.0.tgz"), gzipSync(Buffer.alloc(1024)));
  expect(() => buildCandidateReceipt(goodInput({ dir: empty }))).toThrow(/exactly one package\/package\.json/);
  const garbage = fixture();
  writeFileSync(join(garbage, "opum-ai-context-1.0.0.tgz"), "not a tarball");
  expect(() => buildCandidateReceipt(goodInput({ dir: garbage }))).toThrow(/not a gzipped archive/);
});

test("the expected set is deterministic, eight entries, every one at X", () => {
  const set = expectedCandidateTarballs({ version: VERSION, platforms: PLATFORMS });
  expect(set).toHaveLength(8);
  expect(set.slice(0, 6).map((entry) => entry.name)).toEqual(
    PLATFORMS.map((platform) => `@opum-ai/context-${platform}`),
  );
  expect(set[6]).toEqual({ name: "@opum-ai/context", version: "1.0.0", filename: "opum-ai-context-1.0.0.tgz" });
  expect(set[7]).toEqual({ name: "@opum-ai/lore", version: "1.0.0", filename: "opum-ai-lore-1.0.0.tgz" });
  for (const entry of set) expect(entry.version).toBe("1.0.0");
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
    "--rc",
    "1",
    "--version",
    VERSION,
    "--attestation-id",
    ATTESTATION,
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
  expect(JSON.parse(readFileSync(out, "utf8")).tarballs).toHaveLength(8);
  const inputs = {
    repository: REPOSITORY,
    workflowRef: WORKFLOW_REF,
    runId: "4242",
    runAttempt: "1",
    ref: REF,
    sha: SHA,
    rc: "1",
    version: VERSION,
    attestationId: ATTESTATION,
    platforms: PLATFORMS.join(" "),
  };
  const verifyArgs = [
    "--verify",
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
    "--rc",
    "1",
    "--version",
    VERSION,
    "--attestation-id",
    ATTESTATION,
    "--platforms",
    PLATFORMS.join(" "),
    "--dir",
    dir,
    "--receipt",
    out,
  ];
  // The verify mode re-derives the receipt from the inputs and the bytes and accepts its own.
  const verified = spawnSync(
    process.execPath,
    [join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"), ...verifyArgs],
    {
      encoding: "utf8",
    },
  );
  expect(verified.status).toBe(0);
  // ...and refuses a file that changed after the receipt was written.
  writeFileSync(join(dir, "opum-ai-context-1.0.0.tgz"), "changed after the receipt");
  // A changed byte is no longer a readable tarball, so the re-derivation refuses there first.
  expect(() => verifyCandidateReceipt({ ...inputs, dir, receiptPath: out })).toThrow(
    /not a gzipped archive|not the receipt these inputs and bytes produce/,
  );
  // OCTX-907 item 4: a VALID tarball with the same name and version but different bytes must
  // reach the receipt-vs-bytes comparison, not stop at a parse error.
  const differentDir = fixture();
  writeFileSync(
    join(differentDir, "opum-ai-context-1.0.0.tgz"),
    packed("@opum-ai/context", VERSION, { name: "package/README.md", body: "different bytes" }),
  );
  expect(() => verifyCandidateReceipt({ ...inputs, dir: differentDir, receiptPath: out })).toThrow(
    /not the receipt these inputs and bytes produce/,
  );
  // A stale receipt whose SET is not this candidate's refuses too, even when every byte it lists
  // agrees with the directory it was written for.
  const staleDir = fixture();
  const staleOut = join(tmp(), "candidate-receipt.json");
  const writeStale = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "..", "scripts/candidate-receipt.mjs"),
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
      "--rc",
      "1",
      "--version",
      VERSION,
      "--attestation-id",
      ATTESTATION,
      "--platforms",
      PLATFORMS.join(" "),
      "--dir",
      staleDir,
      "--out",
      staleOut,
    ],
    { encoding: "utf8" },
  );
  expect(writeStale.status).toBe(0);
  const stale = JSON.parse(readFileSync(staleOut, "utf8"));
  stale.tarballs = stale.tarballs.slice(0, 7);
  writeFileSync(staleOut, JSON.stringify(stale));
  expect(() => verifyCandidateReceipt({ ...inputs, dir: staleDir, receiptPath: staleOut })).toThrow(
    /not the receipt these inputs and bytes produce/,
  );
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
/** Mutate the package job's mode-guarded steps; its slice ends at the candidate job's comment. */
const inPackage = (change: (block: string) => string) => inJob(releaseText(), "package", "  # OCTX-883", change);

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
    expect(doc.jobs[name].if, name).toBe(name === "stage-plan" ? STAGE_PLAN_IF : PUBLISH_IF);
    expect([doc.jobs[name].needs].flat(), name).toContain("gate");
  }
  expect(doc.jobs["candidate-receipt"].if).toBe(CANDIDATE_IF);
});

test("the candidate job attests with exactly two write scopes, and names no environment, secret or registry", () => {
  const doc = Bun.YAML.parse(releaseText()) as any;
  const job = doc.jobs["candidate-receipt"];
  // DEC-317 (a13) Q2 refinement: id-token + attestations, for the pinned attestation step only.
  expect(job.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
  expect(job.environment).toBeUndefined();
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/i);
  expect(JSON.stringify(job)).not.toMatch(/registry\.npmjs\.org|npm publish|npm stage/i);
  // No OTHER non-publish job may take either write scope: the candidate's is the only one.
  for (const [name, other] of Object.entries<any>(doc.jobs)) {
    if (name === "publish" || name === "candidate-receipt") continue;
    if (name === "stage-candidate") {
      // OCTX-901: the verify path READS attestations and holds no write scope.
      expect(other.permissions).toEqual({ contents: "read", actions: "read", attestations: "read" });
      continue;
    }
    expect(JSON.stringify(other), name).not.toMatch(/id-token|attestations/i);
  }
  const steps = job.steps as any[];
  const attest = steps.filter((step) => /actions\/attest-build-provenance@/.test(String(step.uses ?? "")));
  expect(attest).toHaveLength(1);
  expect(attest[0].id).toBe("attest");
  expect(attest[0].uses).toMatch(/@[0-9a-f]{40}$/);
  expect(attest[0].with).toEqual({ "subject-path": "candidate-out/*.tgz" });
  const uploads = steps.filter((step) => /actions\/upload-artifact@/.test(String(step.uses ?? "")));
  expect(uploads.map((step) => step.with.name)).toEqual(["candidate-tarballs", "candidate-receipt"]);
  // (d): the tarballs artifact is the packed bytes only; both artifacts are kept >= 45 days.
  expect(uploads[0].with.path).toBe("candidate-out/*.tgz");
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
      releaseText().replace(`    if: "${STAGE_PLAN_IF}"\n    needs: [gate, setup,`, "    needs: [gate, setup,"),
      /job stage-plan is not gated on exactly the release mode/,
    ],
    [
      "the publish guard widened to publish-only",
      releaseText().replace(
        `    # OCTX-883: the exact release-mode guard, so a candidate dispatch can never reach this job.\n    if: "${PUBLISH_IF}"`,
        "    # OCTX-883: the exact release-mode guard, so a candidate dispatch can never reach this job.\n    if: ${{ inputs.publish == true }}",
      ),
      /job publish is not gated on exactly the release mode/,
    ],
    [
      "the publish job does not need the gate",
      releaseText().replace(
        "    needs: [gate, package, stage-candidate, stage-plan]",
        "    needs: [package, stage-candidate, stage-plan]",
      ),
      /job publish does not need the gate/,
    ],
    [
      "provenance-pre loses its release guard",
      releaseText().replace(
        "    needs: [gate]\n    if: ${{ needs.gate.outputs.mode == 'release' }}\n    runs-on: ubuntu-latest\n    # On a release dispatch",
        "    runs-on: ubuntu-latest\n    # On a release dispatch",
      ),
      /job provenance-pre is not gated on exactly the release mode|job provenance-pre does not need the gate/,
    ],
    [
      "a secret on an always-run read gate",
      releaseText().replace(
        "        env:\n          GH_TOKEN: ${{ github.token }}\n        run: node parity/scripts/version-parity.mjs --require",
        "        env:\n          GH_TOKEN: ${{ github.token }}\n          EXTRA: ${{ secrets.OTHER }}\n        run: node parity/scripts/version-parity.mjs --require",
      ),
      /reads a secret and is not gated on exactly the release mode/,
    ],
    [
      "a BRACKETED secret on an always-run read gate",
      releaseText().replace(
        "        env:\n          GH_TOKEN: ${{ github.token }}\n        run: node parity/scripts/version-parity.mjs --require",
        '        env:\n          GH_TOKEN: ${{ github.token }}\n          EXTRA: ${{ secrets["OTHER"] }}\n        run: node parity/scripts/version-parity.mjs --require',
      ),
      /reads a secret and is not gated on exactly the release mode/,
    ],
    [
      "a toJSON-named secret on an always-run read gate",
      releaseText().replace(
        "        env:\n          GH_TOKEN: ${{ github.token }}\n        run: node parity/scripts/version-parity.mjs --require",
        "        env:\n          GH_TOKEN: ${{ github.token }}\n          toJSON: ${{ secrets.OTHER }}\n        run: node parity/scripts/version-parity.mjs --require",
      ),
      /reads a secret and is not gated on exactly the release mode/,
    ],
    // the candidate job's shape
    [
      "the candidate gate removed",
      inCandidate((block) => block.replace(`    if: ${CANDIDATE_IF}\n`, "")),
      /candidate-receipt job is not gated on exactly the candidate mode/,
    ],
    [
      "the candidate gate widened to release",
      inCandidate((block) => block.replace(`    if: ${CANDIDATE_IF}`, `    if: ${STAGE_PLAN_IF}`)),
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
      "the attestations scope removed",
      inCandidate((block) => block.replace("      attestations: write\n", "")),
      /permissions are not exactly/,
    ],
    [
      "an extra write scope on the candidate",
      inCandidate((block) =>
        block.replace("      attestations: write\n", "      attestations: write\n      actions: write\n"),
      ),
      /permissions are not exactly/,
    ],
    [
      "a secret on the candidate",
      inCandidate((block) =>
        block.replace(
          "          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n",
          "          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n          EXTRA: ${{ secrets.OTHER }}\n",
        ),
      ),
      /names a registry, a token, a secret|reads a secret/,
    ],
    [
      "a BRACKETED secret on the candidate",
      inCandidate((block) =>
        block.replace(
          "          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n",
          '          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n          EXTRA: ${{ secrets["OTHER"] }}\n',
        ),
      ),
      /names a registry, a token, a secret/,
    ],
    [
      "a toJSON-named secret on the candidate",
      inCandidate((block) =>
        block.replace(
          "          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n",
          "          ATTESTATION_ID: ${{ steps.attest.outputs.attestation-id }}\n          toJSON: ${{ secrets.OTHER }}\n",
        ),
      ),
      /names a registry, a token, a secret/,
    ],
    [
      "the attest step removed",
      inCandidate((block) =>
        block.replace(
          "      - name: Attest the candidate tarballs (the bytes that ship)\n        # One attestation covers the whole subject set; its id is recorded on every receipt entry.\n        # This is the ONLY reason the job holds id-token: write and attestations: write.\n        id: attest\n        uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2\n        with:\n          subject-path: candidate-out/*.tgz\n",
          "",
        ),
      ),
      /live steps|expected exactly/,
    ],
    [
      "the attest subject path widened",
      inCandidate((block) => block.replace("subject-path: candidate-out/*.tgz", "subject-path: candidate-out/")),
      /with: is not exactly/,
    ],
    [
      "the attest action unpinned",
      inCandidate((block) =>
        block.replace("attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8", "attest-build-provenance@v4"),
      ),
      /with: is not exactly|is not actions\/attest-build-provenance/,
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
    // The package job runs in both modes; its release-only steps and the candidate alias step
    // must keep their exact guards (DEC-317 a13 Q1: a candidate never packs an rc package).
    [
      "a release-only package step loses its guard",
      inPackage((block) =>
        block.replace(
          "      - name: \"Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)\"\n        # Release-mode only: there is no rc launcher in a qualifying candidate.\n        if: ${{ needs.gate.outputs.mode == 'release' }}\n",
          '      - name: "Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)"\n        # Release-mode only: there is no rc launcher in a qualifying candidate.\n',
        ),
      ),
      /package step .* is not gated on exactly the release mode/,
    ],
    [
      "the README shared step re-gated release-only",
      inPackage((block) =>
        block.replace(
          '      - name: "Shipped-README version assertions against the PACKED tarball (LCLI-510)"\n        # The X half runs in BOTH modes',
          "      - name: \"Shipped-README version assertions against the PACKED tarball (LCLI-510)\"\n        if: ${{ needs.gate.outputs.mode == 'release' }}\n        # The X half runs in BOTH modes",
        ),
      ),
      /package shared step .* carries a step-level if/,
    ],
    [
      "the README rc half loses its release branch",
      inPackage((block) =>
        block.replace(
          '          if [ "$MODE" = "release" ]; then\n            node scripts/shipped-readme-version.mjs --tarball "$RC_TARBALL"\n          fi\n',
          '          node scripts/shipped-readme-version.mjs --tarball "$RC_TARBALL"\n',
        ),
      ),
      /run text is not byte for byte its pinned text/,
    ],
    [
      "the README step loses its MODE env",
      inPackage((block) => block.replace("        env:\n          MODE: ${{ needs.gate.outputs.mode }}\n", "")),
      /does not carry exactly the MODE env/,
    ],
    [
      "the equivalence step gains continue-on-error",
      inPackage((block) =>
        block.replace(
          '      - name: "Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)"\n',
          '      - name: "Launcher equivalence: X-rc.N and X differ only by the version string (Article 3 clause 5, LCLI-621)"\n        continue-on-error: true\n',
        ),
      ),
      /launcher equivalence step carries continue-on-error/,
    ],
    [
      "the package job gains continue-on-error",
      inPackage((block) =>
        block.replace(
          "  package:\n    name: package + install-sanity (dry-run, never publishes)\n",
          "  package:\n    name: package + install-sanity (dry-run, never publishes)\n    continue-on-error: true\n",
        ),
      ),
      /the package job carries continue-on-error/,
    ],
    [
      "the equivalence softened with || true",
      inPackage((block) =>
        block.replace(
          'node scripts/launcher-equivalence.mjs --rc "$RC_TARBALL" --final "$ROOT_TARBALL" \\\n',
          'node scripts/launcher-equivalence.mjs --rc "$RC_TARBALL" --final "$ROOT_TARBALL" || true \\\n',
        ),
      ),
      /byte for byte/,
    ],
    [
      "the rc launcher pack loses its guard",
      inPackage((block) =>
        block.replace(
          "        if: ${{ needs.gate.outputs.mode == 'release' }}\n        # The EIGHTH tarball.",
          "        # The EIGHTH tarball.",
        ),
      ),
      /package step .* is not gated on exactly the release mode/,
    ],
    [
      "the candidate alias step widened to release",
      inPackage((block) =>
        block.replace(
          "        if: ${{ needs.gate.outputs.mode == 'candidate' }}",
          "        if: ${{ needs.gate.outputs.mode == 'release' }}",
        ),
      ),
      /package candidate alias step is not gated on exactly the candidate mode/,
    ],
  ];
  for (const [label, mutated, pattern] of mutations) {
    const problems = workflowProblems(mutated);
    expect(problems.length, `${label} did not go red`).toBeGreaterThan(0);
    expect(problems.join("\n"), label).toMatch(pattern);
  }
});
