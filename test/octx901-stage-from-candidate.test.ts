import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { buildCandidateReceipt } from "../scripts/candidate-receipt.mjs";
import { CANDIDATE_STAGE_JOB_NAME, declarationProblems } from "../scripts/check-candidate-declaration.mjs";
import {
  attestationProblems,
  candidateRunProblems,
  candidateShaProblems,
  candidateStagingProblems,
  reachableProblems,
  stagedEntries,
} from "../scripts/verify-candidate.mjs";
import { releaseText, workflowProblems } from "./candidate-workflow-scan";

/**
 * OCTX-901 (DEC-317 Q11 item 4, and (a13) Q2 A), narrowed by DEC-317 (a47): the
 * stage-from-candidate verifier. The stored candidate is bound to its own run record, its signed
 * attestation, M == S (the release run head M MUST EQUAL the candidate commit S; S != M is
 * refused by name) and M-on-main; every refusal is exercised beside a clean case. The attestation
 * predicate is run against a committed REAL `gh attestation verify --format json` fixture.
 */

const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const REPOSITORY = "opum-ai/opum-context";
const S = "a".repeat(40);
const M = "b".repeat(40);
const VERSION = "1.0.0";
const REF = "refs/heads/release/1.0.0";
const WORKFLOW_REF = `${REPOSITORY}/.github/workflows/release.yml@${REF}`;
const ATTESTATION = "1234567890";

const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "octx901-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A REAL gzipped ustar tarball carrying one `package/package.json` member. */
function packed(name: string, version: string): Buffer {
  const body = Buffer.from(JSON.stringify({ name, version }));
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0, 100, "utf8");
  header.write("0000644\0", 100, "utf8");
  header.write("0000000\0", 108, "utf8");
  header.write("0000000\0", 116, "utf8");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
  header.write("00000000000\0", 136, "utf8");
  header.write("        ", 148, "utf8");
  header.write("0", 156, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, body, padding, Buffer.alloc(1024)]));
}

/** The eight candidate tarballs, each carrying its own real manifest at X. */
function fixture(): string {
  const dir = tmp();
  for (const platform of PLATFORMS) {
    writeFileSync(
      join(dir, `opum-ai-context-${platform}-${VERSION}.tgz`),
      packed(`@opum-ai/context-${platform}`, VERSION),
    );
  }
  writeFileSync(join(dir, `opum-ai-context-${VERSION}.tgz`), packed("@opum-ai/context", VERSION));
  writeFileSync(join(dir, `opum-ai-lore-${VERSION}.tgz`), packed("@opum-ai/lore", VERSION));
  return dir;
}

function receipt(over: Record<string, unknown> = {}, dir = fixture()) {
  return buildCandidateReceipt({
    repository: REPOSITORY,
    workflowRef: WORKFLOW_REF,
    runId: "4242",
    runAttempt: "1",
    ref: REF,
    sha: S,
    rc: "1",
    version: VERSION,
    attestationId: ATTESTATION,
    platforms: PLATFORMS.join(" "),
    dir,
    ...over,
  });
}

function input(over: Record<string, unknown> = {}) {
  const dir = fixture();
  return {
    receipt: receipt({}, dir),
    input: { dir, repository: REPOSITORY, runId: "4242", version: VERSION, platforms: PLATFORMS.join(" ") },
    ...over,
  };
}

test("the staged set is derived from the receipt: the six platforms only (DEC-317 a17)", () => {
  const r = receipt();
  const staged = stagedEntries(r);
  expect(staged).toHaveLength(6);
  expect(staged.map((entry) => String(entry.name))).toEqual(
    PLATFORMS.map((platform) => `@opum-ai/context-${platform}`),
  );
  expect(staged.some((entry) => String(entry.name) === "@opum-ai/context")).toBe(false);
  expect(staged.some((entry) => String(entry.name) === "@opum-ai/lore")).toBe(false);
});

test("a stored candidate that agrees with its receipt is accepted; every other shape refuses", () => {
  {
    const { receipt: r, input: clean } = input();
    expect(candidateStagingProblems(r, clean)).toEqual([]);
  }
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a receipt for another repository", { repository: "opum-ai/opum-tasks" }, /belongs to/],
    ["a receipt from another workflow", { workflow: ".github/workflows/ci.yml" }, /was not packed by release\.yml/],
    ["a receipt for another run", { run_id: 999 }, /not the requested/],
    ["a receipt from a tag", { ref: "refs/tags/v1.0.0" }, /named branch/],
    ["a receipt with an extra key", { extra: true }, /receipt keys/],
    ["an rc candidate label of zero", { rc: 0 }, /rc/],
    ["an attempt of zero", { run_attempt: 0 }, /run_attempt/],
  ];
  for (const [label, change, re] of bad) {
    const { receipt: r, input: clean } = input();
    expect(candidateStagingProblems({ ...r, ...change }, clean).join("\n"), label).toMatch(re);
  }
  {
    const { receipt: r, input: clean } = input();
    const missing = JSON.parse(JSON.stringify(r));
    missing.tarballs = missing.tarballs.slice(0, 7);
    expect(candidateStagingProblems(missing, clean).join("\n")).toMatch(/expected exactly 8/);
  }
  {
    const { receipt: r, input: clean } = input();
    const rc = JSON.parse(JSON.stringify(r));
    rc.tarballs[6].version = "1.0.0-rc.1";
    expect(candidateStagingProblems(rc, clean).join("\n")).toMatch(/not the candidate version/);
  }
  {
    const { receipt: r, input: clean } = input();
    const wrongName = JSON.parse(JSON.stringify(r));
    wrongName.tarballs[0].filename = "opum-ai-context-1.0.0.tgz";
    expect(candidateStagingProblems(wrongName, clean).join("\n")).toMatch(/filename/);
  }
  {
    const { receipt: r, input: clean } = input();
    const twoAttestations = JSON.parse(JSON.stringify(r));
    twoAttestations.tarballs[0].attestation_id = "999";
    expect(candidateStagingProblems(twoAttestations, clean).join("\n")).toMatch(/attestation ids/);
  }
  {
    const { receipt: r, input: clean } = input();
    expect(candidateStagingProblems(r, { ...clean, version: "1.0.0-rc.1" }).join("\n")).toMatch(
      /expected candidate set could not be derived/,
    );
  }
});

test("the directory must hold exactly the receipt's tarballs, and every byte must hash to its integrity", () => {
  const { receipt: r, input: clean } = input();
  writeFileSync(join(clean.dir, "SHA512.txt"), "x sha512-y\n");
  expect(candidateStagingProblems(r, clean).join("\n")).toMatch(/unexpected SHA512\.txt/);

  const { receipt: r2, input: clean2 } = input();
  rmSync(join(clean2.dir, "opum-ai-lore-1.0.0.tgz"));
  expect(candidateStagingProblems(r2, clean2).join("\n")).toMatch(/missing opum-ai-lore-1\.0\.0\.tgz/);

  const { receipt: r3, input: clean3 } = input();
  writeFileSync(join(clean3.dir, "opum-ai-context-1.0.0.tgz"), packed("@opum-ai/context", VERSION).subarray(0, 30));
  expect(candidateStagingProblems(r3, clean3).join("\n")).toMatch(/hashes to .* not the receipt's integrity/);
});

test("the candidate's own run record must be this repository's release.yml at S, or every mismatch refuses", () => {
  const clean = {
    id: 4242,
    path: ".github/workflows/release.yml",
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_sha: S,
    head_branch: "release/1.0.0",
    run_attempt: 1,
  };
  const r = receipt();
  expect(candidateRunProblems(clean, { repository: REPOSITORY, receipt: r })).toEqual([]);
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["another workflow file", { path: ".github/workflows/ci.yml" }, /workflow path/],
    ["another repository", { repository: { full_name: "opum-ai/opum-tasks" } }, /belongs to/],
    ["a fork head", { head_repository: { full_name: "evil/opum-context" } }, /head repository/],
    ["a pull_request event", { event: "pull_request" }, /triggered by/],
    ["a failed run", { conclusion: "failure" }, /completed\/success/],
    ["an unfinished run", { status: "in_progress", conclusion: null }, /completed\/success/],
    ["a different commit", { head_sha: M }, /head_sha/],
    ["a different branch", { head_branch: "main" }, /head_branch/],
    ["another attempt", { run_attempt: 2 }, /attempt/],
    ["another run id", { id: 999 }, /not the receipt's run/],
    ["no id", { id: 0 }, /id/],
  ];
  for (const [label, change, re] of bad) {
    expect(
      candidateRunProblems({ ...clean, ...change }, { repository: REPOSITORY, receipt: r }).join("\n"),
      label,
    ).toMatch(re);
  }
  for (const unreadable of [null, [], "x", 7]) {
    expect(candidateRunProblems(unreadable, { repository: REPOSITORY, receipt: r }).length).toBeGreaterThan(0);
  }
});

test("S must equal M (DEC-317 (a47)), and M must be on a fresh main; the two are refused separately", () => {
  // Equal commits pass; M reachable from a fresh origin/main passes.
  expect(candidateShaProblems(S, S)).toEqual([]);
  expect(reachableProblems(M, "origin/main", () => ({ status: 0 }))).toEqual([]);
  // Any unequal pair is refused BY NAME as S != M, citing DEC-317 (a47).
  for (const staging of [M, "c".repeat(40)]) {
    const problems = candidateShaProblems(S, staging).join("\n");
    expect(problems).toContain("S != M");
    expect(problems).toContain("DEC-317 (a47)");
  }
  // Malformed or missing inputs fail closed, on either side.
  for (const bad of ["", "short", "g".repeat(40), "A".repeat(40), undefined, null, 7, {}]) {
    expect(candidateShaProblems(bad, S).length, `candidate sha ${JSON.stringify(bad)}`).toBeGreaterThan(0);
    expect(candidateShaProblems(S, bad).length, `staging sha ${JSON.stringify(bad)}`).toBeGreaterThan(0);
  }
  // M must be reachable from a fresh origin/main; refusals name which check failed.
  expect(reachableProblems(M, "origin/main", () => ({ status: 1 })).join("\n")).toMatch(
    /the staging head M .* is not reachable from origin\/main/,
  );
  expect(reachableProblems(M, "origin/main", () => ({ status: 1 }), "M, the staging head,").join("\n")).toMatch(
    /M, the staging head, .* is not reachable from origin\/main/,
  );
  expect(reachableProblems(M, "origin/main", () => undefined as never).join("\n")).toMatch(/returned no result/);
  expect(
    reachableProblems(M, "origin/main", () => {
      throw new Error("git missing");
    }).join("\n"),
  ).toMatch(/could not check/);
  expect(reachableProblems(M, "", () => ({ status: 0 })).join("\n")).toMatch(/no reachability ref/);
  expect(reachableProblems("short", "origin/main", () => ({ status: 0 })).join("\n")).toMatch(/40 lowercase hex/);
});

test("the attestation predicate is judged against gh's REAL output shape (a committed fixture)", () => {
  const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/gh-attestation-verify.json"), "utf8"));
  const uri: string | undefined = fixture?.[0]?.verificationResult?.signature?.certificate?.runInvocationURI;
  expect(typeof uri).toBe("string");
  expect(uri).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/[1-9][0-9]*\/attempts\/[1-9][0-9]*$/);
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/([1-9][0-9]*)\/attempts\/([1-9][0-9]*)$/.exec(
    uri ?? "",
  );
  expect(match).not.toBeNull();
  const [, repo = "", runId = "", attempt = ""] = match ?? [];
  expect(attestationProblems(fixture, { repository: repo, runId, runAttempt: attempt })).toEqual([]);
  expect(
    attestationProblems(fixture, { repository: repo, runId: "99999999999", runAttempt: attempt }).join("\n"),
  ).toMatch(/does not name the candidate run/);
  expect(attestationProblems(fixture, { repository: repo, runId, runAttempt: "10" }).join("\n")).toMatch(
    /does not name the candidate run/,
  );
  expect(
    attestationProblems(fixture, { repository: "opum-ai/opum-context", runId, runAttempt: attempt }).join("\n"),
  ).toMatch(/does not name the candidate run/);
  for (const unreadable of [null, [], {}, "x"]) {
    expect(attestationProblems(unreadable, { repository: repo, runId, runAttempt: attempt }).length).toBeGreaterThan(0);
  }
});

test("the declaration is resolved across attempts (the resume trap), both directions", () => {
  type Attempt = { conclusion: string | null; run_attempt: number };
  const jobs = (attempts: Attempt[], totalCount = attempts.length) => ({
    total_count: totalCount,
    jobs: attempts.map((attempt) => ({ name: CANDIDATE_STAGE_JOB_NAME, ...attempt })),
  });
  const one = (conclusion: string | null, run_attempt = 1): Attempt => ({ conclusion, run_attempt });
  const completed = (run_attempt: number) => ({ run_attempt, status: "completed" });
  // Clean cases.
  expect(declarationProblems(jobs([one("skipped")]), { candidateRunId: "", run: completed(1) })).toEqual({
    problems: [],
    declared: false,
  });
  expect(declarationProblems(jobs([one("success")]), { candidateRunId: "4242", run: completed(1) })).toEqual({
    problems: [],
    declared: true,
  });
  // The resume trap: success in attempt 1, skipped in attempt 2.
  expect(
    declarationProblems(jobs([one("success", 1), one("skipped", 2)]), { candidateRunId: "4242", run: completed(2) }),
  ).toEqual({ problems: [], declared: true });
  // A failed first attempt does not override a successful re-run.
  expect(
    declarationProblems(jobs([one("failure", 1), one("success", 2)]), { candidateRunId: "4242", run: completed(2) }),
  ).toEqual({ problems: [], declared: true });
  // B1: a LATER failure (or an in-progress attempt) beats an earlier success.
  expect(
    declarationProblems(jobs([one("success", 1), one("failure", 2)]), {
      candidateRunId: "4242",
      run: completed(2),
    }).problems.join("\n"),
  ).toMatch(/attempt 2\) concluded "failure"/);
  expect(
    declarationProblems(jobs([one("success", 1), one(null, 2)]), {
      candidateRunId: "4242",
      run: completed(2),
    }).problems.join("\n"),
  ).toMatch(/attempt 2\) is still in progress/);
  // N2: a running run whose current attempt has not created its stage-candidate job yet refuses;
  // with the current attempt listed it proceeds.
  expect(
    declarationProblems(jobs([one("success", 1)]), {
      candidateRunId: "4242",
      run: { run_attempt: 2, status: "in_progress" },
    }).problems.join("\n"),
  ).toMatch(/highest stage-candidate attempt listed is 1.*has not created its stage-candidate job/);
  expect(
    declarationProblems(jobs([one("success", 2)]), {
      candidateRunId: "4242",
      run: { run_attempt: 2, status: "in_progress" },
    }),
  ).toEqual({ problems: [], declared: true });
  // The guards (each a mutation of a clean payload).
  const bad: Array<[string, unknown, string, RegExp]> = [
    [
      "a failed most-recent non-skipped attempt",
      jobs([one("failure", 1), one("skipped", 2)]),
      "4242",
      /most recent non-skipped stage-candidate attempt \(attempt 1\) concluded "failure"/,
    ],
    ["an in-progress most-recent attempt", jobs([one(null, 1)]), "4242", /is still in progress/],
    [
      "every attempt skipped but a candidate declared",
      jobs([one("skipped", 1), one("skipped", 2)]),
      "4242",
      /every attempt's .* is skipped/,
    ],
    ["a success with no declared id", jobs([one("success")]), "", /but no candidate_run_id was declared/],
    [
      "a duplicate stage-candidate job in one attempt",
      jobs([one("success", 1), one("success", 1)]),
      "",
      /attempt 1 carries two/,
    ],
    ["a missing stage-candidate job", { total_count: 0, jobs: [] }, "", /carries no .* job/],
    ["an unreadable run_attempt", jobs([one("success", 0)]), "", /no readable run_attempt/],
    [
      "a short read",
      { total_count: 3, jobs: [{ name: CANDIDATE_STAGE_JOB_NAME, conclusion: "success", run_attempt: 1 }] },
      "",
      /truncated read/,
    ],
    ["an unreadable run record", jobs([one("success")]), "", /run record is unreadable/],
  ];
  const highestAttempt = (payload: unknown) => {
    const rows = (payload as { jobs?: Array<{ run_attempt?: unknown }> } | null)?.jobs;
    const attempts = Array.isArray(rows)
      ? rows
          .map((row) => row?.run_attempt)
          .filter((attempt): attempt is number => Number.isSafeInteger(attempt) && (attempt as number) > 0)
      : [];
    return attempts.length > 0 ? Math.max(...attempts) : 1;
  };
  for (const [label, payload, id, re] of bad) {
    // N-4: a two-attempt case gets a matching run_attempt, so the run record is consistent with
    // the payload rather than passing through the completed-run branch alone.
    const run = label === "an unreadable run record" ? null : completed(highestAttempt(payload));
    expect(declarationProblems(payload, { candidateRunId: id, run }).problems.join("\n"), label).toMatch(re);
  }
  // N-1: the run record's own fields are validated.
  expect(
    declarationProblems(jobs([one("success")]), {
      candidateRunId: "4242",
      run: { run_attempt: "2", status: "completed" },
    }).problems.join("\n"),
  ).toMatch(/run_attempt .* is not a positive integer/);
  expect(
    declarationProblems(jobs([one("success")]), {
      candidateRunId: "4242",
      run: { run_attempt: 0, status: "completed" },
    }).problems.join("\n"),
  ).toMatch(/run_attempt .* is not a positive integer/);
  expect(
    declarationProblems(jobs([one("success")]), {
      candidateRunId: "4242",
      run: { run_attempt: 1, status: "" },
    }).problems.join("\n"),
  ).toMatch(/no readable status/);
  // N-b: a run record with no status KEY at all refuses the same way.
  expect(
    declarationProblems(jobs([one("success")]), { candidateRunId: "4242", run: { run_attempt: 1 } }).problems.join(
      "\n",
    ),
  ).toMatch(/no readable status/);
  for (const badId of ["0", "x", "4242\n"]) {
    expect(
      declarationProblems(jobs([one("success")]), { candidateRunId: badId, run: completed(1) }).problems.length,
      badId,
    ).toBeGreaterThan(0);
  }
  for (const unreadable of [null, [], "x", { jobs: "x" }]) {
    expect(declarationProblems(unreadable, { candidateRunId: "", run: completed(1) }).problems.length).toBeGreaterThan(
      0,
    );
  }
});

test("the CLI stages exactly the six stored platform bytes where S equals M (DEC-317 (a47)) and M is on main", () => {
  const dir = tmp();
  const git = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "-b", "main");
  const commit = (message: string) =>
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", message);
  const head = () => spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  commit("before the candidate");
  const before = head();
  commit("candidate S = staging head M");
  const s = head();
  const m = s; // DEC-317 (a47): the release run head M MUST EQUAL the candidate commit S
  git("update-ref", "refs/remotes/origin/main", m);

  const candidateDir = join(dir, "candidate-dl");
  mkdirSync(candidateDir);
  const platforms = PLATFORMS;
  for (const platform of platforms) {
    writeFileSync(
      join(candidateDir, `opum-ai-context-${platform}-${VERSION}.tgz`),
      packed(`@opum-ai/context-${platform}`, VERSION),
    );
  }
  writeFileSync(join(candidateDir, `opum-ai-context-${VERSION}.tgz`), packed("@opum-ai/context", VERSION));
  writeFileSync(join(candidateDir, `opum-ai-lore-${VERSION}.tgz`), packed("@opum-ai/lore", VERSION));
  const makeReceiptAndRun = (sha: string, suffix: string) => {
    const r = buildCandidateReceipt({
      repository: REPOSITORY,
      workflowRef: WORKFLOW_REF,
      runId: "4242",
      runAttempt: "1",
      ref: REF,
      sha,
      rc: "1",
      version: VERSION,
      attestationId: ATTESTATION,
      platforms: platforms.join(" "),
      dir: candidateDir,
    });
    const receiptFile = join(dir, `candidate-receipt-${suffix}.json`);
    writeFileSync(receiptFile, JSON.stringify(r));
    const runFile = join(dir, `run-${suffix}.json`);
    writeFileSync(
      runFile,
      JSON.stringify({
        id: 4242,
        path: ".github/workflows/release.yml",
        repository: { full_name: REPOSITORY },
        head_repository: { full_name: REPOSITORY },
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "success",
        head_sha: sha,
        head_branch: "release/1.0.0",
        run_attempt: 1,
      }),
    );
    return { receiptFile, runFile };
  };
  const mainPair = makeReceiptAndRun(s, "main");
  const receiptFile = mainPair.receiptFile;
  const runFile = mainPair.runFile;
  const out = join(dir, "release-out");
  const args = [
    "--receipt",
    receiptFile,
    "--run-json",
    runFile,
    "--dir",
    candidateDir,
    "--repository",
    REPOSITORY,
    "--run-id",
    "4242",
    "--version",
    VERSION,
    "--platforms",
    platforms.join(" "),
    "--sha",
    m,
    "--head-reachable-from",
    "origin/main",
    "--out",
    out,
  ];
  const run = (extra: string[] = []) =>
    spawnSync(process.execPath, [join(import.meta.dir, "..", "scripts/verify-candidate.mjs"), ...args, ...extra], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const argsWith = (overrides: Record<string, string>) => {
    const next = [...args];
    for (const [flag, value] of Object.entries(overrides)) {
      const at = next.indexOf(flag);
      expect(at, flag).toBeGreaterThan(-1);
      next[at + 1] = value;
    }
    return next;
  };
  const runWith = (overrides: Record<string, string>) =>
    spawnSync(process.execPath, [join(import.meta.dir, "..", "scripts/verify-candidate.mjs"), ...argsWith(overrides)], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const ok = run();
  expect(ok.status, ok.stderr).toBe(0);
  expect(String(ok.stdout)).toContain("candidate_run_id=4242");
  expect(String(ok.stdout)).toContain("staged_count=6");
  const files = platforms.map((platform) => `opum-ai-context-${platform}-1.0.0.tgz`);
  for (const filename of files) expect(String(ok.stdout)).toContain(`staged ${filename} sha512-`);
  expect(String(ok.stdout)).not.toContain("opum-ai-context-1.0.0.tgz");
  expect(String(ok.stdout)).not.toContain("opum-ai-lore-1.0.0.tgz");
  expect(
    readFileSync(join(out, "opum-ai-context-linux-x64-1.0.0.tgz")).equals(
      readFileSync(join(candidateDir, "opum-ai-context-linux-x64-1.0.0.tgz")),
    ),
  ).toBe(true);

  // DEC-317 (a47): S is a PROPER ANCESTOR of M (receipt sha = the earlier commit, staging head =
  // M, M on fresh main): refused by name as S != M, and nothing is staged.
  const ancestorPair = makeReceiptAndRun(before, "ancestor");
  const outAncestor = join(dir, "release-out-ancestor");
  const properAncestor = runWith({
    "--receipt": ancestorPair.receiptFile,
    "--run-json": ancestorPair.runFile,
    "--out": outAncestor,
  });
  expect(properAncestor.status, properAncestor.stderr).toBe(1);
  expect(String(properAncestor.stderr)).toContain("S != M");
  expect(String(properAncestor.stderr)).toContain("DEC-317 (a47)");
  expect(existsSync(outAncestor)).toBe(false);

  // M off main refuses, and nothing is staged. `origin/other` points at the earlier commit, which
  // does not contain M.
  git("update-ref", "refs/remotes/origin/other", before);
  const out2 = join(dir, "release-out-2");
  const offMain = runWith({ "--head-reachable-from": "origin/other", "--out": out2 });
  expect(offMain.status, offMain.stderr).toBe(1);
  expect(String(offMain.stderr)).toContain("M, the staging head");
  expect(existsSync(out2)).toBe(false);

  // `--reachable-from` is gone: passing it is a usage refusal (exit 2).
  const oldFlag = run(["--reachable-from", m]);
  expect(oldFlag.status, String(oldFlag.stderr)).toBe(2);
  expect(String(oldFlag.stderr)).toContain("usage: verify-candidate.mjs");
});

test("a missing candidate directory refuses before anything is staged", () => {
  const { receipt: r, input: clean } = input();
  rmSync(clean.dir, { recursive: true, force: true });
  expect(candidateStagingProblems(r, clean).join("\n")).toMatch(/unreadable|does not hold/);
});

// --- the release-verify half: the declaration cross-check ----------------------------------------

const verifyText = () => readFileSync(join(import.meta.dir, "..", ".github/workflows/release-verify.yml"), "utf8");
const verifySteps = (source = verifyText()) => (Bun.YAML.parse(source) as any).jobs.verify.steps as any[];
const stepIndex = (steps: any[], predicate: (step: any) => boolean) => steps.findIndex(predicate);

test("release-verify takes candidate_run_id and cross-checks it against the staging run's own record", () => {
  const doc = Bun.YAML.parse(verifyText()) as any;
  const input = doc.on.workflow_dispatch.inputs.candidate_run_id;
  expect(input?.type).toBe("string");
  expect(input?.default).toBe("");
  expect(String(input?.description)).toMatch(/stored candidate/);

  const steps = verifySteps();
  const declaration = steps.find((step) => String(step.name ?? "").includes("Cross-check the candidate declaration"));
  expect(declaration).toBeDefined();
  expect(declaration.id).toBe("declaration");
  expect(declaration.env?.RUN_ID).toBe("${{ inputs.run_id }}");
  expect(declaration.env?.CANDIDATE_RUN_ID).toBe("${{ inputs.candidate_run_id }}");
  expect(String(declaration.run)).toContain(
    'check-candidate-declaration.mjs --jobs-json staging-jobs.json --run-json staging-run.json --candidate-run-id "$CANDIDATE_RUN_ID"',
  );
  expect(String(declaration.run)).toContain("actions/runs/${RUN_ID}/jobs");
  // B-1: the run record is fetched HERE, after the checkout that wipes the workspace, and
  // BEFORE the jobs fetch.
  expect(String(declaration.run)).toContain('gh api "repos/${REPOSITORY}/actions/runs/${RUN_ID}" > staging-run.json');
  const runFetchAt = String(declaration.run).indexOf("> staging-run.json");
  const jobsFetchAt = String(declaration.run).indexOf("/jobs?filter=all");
  expect(runFetchAt).toBeGreaterThan(-1);
  expect(jobsFetchAt).toBeGreaterThan(runFetchAt);
  // filter=all, paginated, and combined; the script's total_count guard refuses a short read.
  expect(String(declaration.run)).toContain("--paginate --slurp");
  expect(String(declaration.run)).toContain("filter=all");
  expect(String(declaration.run)).toContain("total_count");
  // The script is read from the staging run's own tree, so the declaration runs after that checkout.
  const checkout = stepIndex(steps, (step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  expect(checkout).toBeGreaterThan(-1);
  expect(stepIndex(steps, (step) => step.id === "declaration")).toBeGreaterThan(checkout);
  const sparse = String(steps[checkout].with?.["sparse-checkout"] ?? "");
  expect(sparse).toContain("/scripts/check-candidate-declaration.mjs");
  expect(sparse).toContain("/scripts/is-main.mjs");
});

test("a declared candidate whose receipt artifact is gone refuses, and the check cannot be dropped", () => {
  const steps = verifySteps();
  const receipt = steps.find((step) => String(step.name ?? "").includes("must retain its receipt artifact"));
  expect(receipt).toBeDefined();
  // js-yaml drops the `${{ }}` wrapper from an `if:` expression, so pin the raw file line too.
  expect(String(receipt.if)).toContain("steps.declaration.outputs.declared");
  expect(String(receipt.if)).toContain("declared");
  expect(verifyText()).toContain("if: steps.declaration.outputs.declared == 'declared'");
  expect(String(receipt.run)).toContain("release-candidate-receipt");
  expect(String(receipt.run)).toContain("actions/runs/${RUN_ID}/artifacts");
  // A dropped declaration flag, a dropped input and a dropped artifact name each fail the pins.
  const declarationStep = (source: string) =>
    (Bun.YAML.parse(source) as any).jobs.verify.steps.find((step: any) => step.id === "declaration");
  const receiptStep = (source: string) =>
    (Bun.YAML.parse(source) as any).jobs.verify.steps.find((step: any) => step.id === "receipt");
  const mutations: Array<[string, string, (source: string) => boolean]> = [
    [
      "the declaration loses its candidate_run_id env",
      verifyText().replace(
        "          CANDIDATE_RUN_ID: ${{ inputs.candidate_run_id }}\n        run: |\n          set -euo pipefail\n          # Fetch the run record HERE",
        "        run: |\n          set -euo pipefail\n          # Fetch the run record HERE",
      ),
      (source) => declarationStep(source)?.env?.CANDIDATE_RUN_ID === "${{ inputs.candidate_run_id }}",
    ],
    [
      "the declaration stops passing the candidate run id",
      verifyText().replace(`--candidate-run-id "$CANDIDATE_RUN_ID"`, ""),
      (source) => String(declarationStep(source)?.run ?? "").includes(`--candidate-run-id "$CANDIDATE_RUN_ID"`),
    ],
    [
      "the receipt step stops requiring the artifact",
      verifyText().replaceAll("release-candidate-receipt", "npm-packages"),
      (source) => String(receiptStep(source)?.run ?? "").includes("release-candidate-receipt"),
    ],
    [
      "the receipt step loses its declared condition",
      verifyText().replace("        if: steps.declaration.outputs.declared == 'declared'\n", ""),
      (source) => String(receiptStep(source)?.if ?? "").includes("steps.declaration.outputs.declared"),
    ],
  ];
  for (const [label, source, intact] of mutations) {
    expect(source, `${label} did not change the file`).not.toBe(verifyText());
    expect(intact(source), label).toBe(false);
  }
});

test("the stage verifier runs no packer: its only child process is git", () => {
  const source = readFileSync(join(import.meta.dir, "..", "scripts/verify-candidate.mjs"), "utf8");
  // It may spawn git for the M-on-fresh-main ancestry check and nothing else.
  const spawned = [...source.matchAll(/spawnSync\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  expect(spawned.length).toBeGreaterThan(0);
  for (const command of spawned) expect(command).toBe("git");
  // No packer, publisher or stager appears as a command anywhere in the file.
  expect(source).not.toMatch(/\bnpm\s+(?:pack|publish|stage)\b/);
  expect(source).not.toMatch(/\bbun\s+(?:build|pack|publish)\b/);
  expect(source).not.toMatch(/\b(?:yarn|pnpm|npx|bunx)\b/);
});

// --- the workflow wiring (DEC-317 (a17): six platforms, no packer, no credential) ----------------

test("the clean release workflow passes the stage-from-candidate scanner", () => {
  expect(workflowProblems(releaseText())).toEqual([]);
});

test("every stage-from-candidate guard goes red when its line is mutated", () => {
  const mutations: Array<[string, string, RegExp]> = [
    [
      "the stage-candidate gate removed",
      releaseText().replace("    if: inputs.candidate_run_id != ''\n", ""),
      /stage-candidate job is not gated/,
    ],
    [
      "an attestations write scope",
      releaseText().replace("      attestations: read\n", "      attestations: write\n"),
      /permissions are not exactly/,
    ],
    [
      "an environment on the verify path",
      releaseText().replace(
        "    name: stage from a stored candidate (verify; no credential)\n",
        "    name: stage from a stored candidate (verify; no credential)\n    environment: npm-release\n",
      ),
      /names an environment|keys/,
    ],
    [
      "a packer on the stage path",
      releaseText().replace("          node scripts/verify-candidate.mjs \\", "          npm pack . \\"),
      /runs a packer|does not run scripts\/verify-candidate/,
    ],
    [
      "the attestation step renamed",
      releaseText().replace(
        "Verify every stored tarball against the candidate's signed attestation (#80 N2)",
        "Verify the tarball",
      ),
      /no step named|does not verify each tarball/,
    ],
    ["the plain-latest read dropped", releaseText().replace("dist-tags.latest", "dist-tags.next"), /plain latest/],
    [
      "the consumed-X refusal renamed",
      releaseText().replace("DEC-317 (a17) (iv): publishing X", "DEC-317 publishing X"),
      /already-published X/,
    ],
    ["the six-line manifest count widened", releaseText().replace('!= "6"', '!= "7"'), /six-line stage manifest/],
    [
      "stage-plan stops depending on stage-candidate",
      releaseText().replace("package, stage-candidate, release-gate-probe", "package, release-gate-probe"),
      /stage-plan does not need stage-candidate/,
    ],
    [
      "the package job runs on the candidate path",
      releaseText().replace("    if: inputs.candidate_run_id == ''\n", ""),
      /package job is not gated off/,
    ],
  ];
  for (const [label, mutated, pattern] of mutations) {
    expect(mutated, `${label} did not change the file`).not.toBe(releaseText());
    expect(workflowProblems(mutated).join("\n"), label).toMatch(pattern);
  }
});

test("release-provenance --candidate is --post only", () => {
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dir, "..", "scripts/release-provenance.mjs"), "--pre", "--candidate"],
    {
      encoding: "utf8",
    },
  );
  expect(run.status).not.toBe(0);
  expect(String(run.stderr)).toContain("--candidate applies only to --post");
});

test("release-verify is candidate-aware: six platforms, alias skipped, platform integrity, tag_sha=S", () => {
  const doc = Bun.YAML.parse(verifyText()) as any;
  expect(doc.jobs["stage-alias"].if).toBe("inputs.candidate_run_id == ''");
  expect(doc.jobs.verify.outputs.tag_sha).toBe("${{ steps.receipt.outputs.tag_sha }}");
  const derive = doc.jobs.verify.steps.find((step: any) => step.id === "derive");
  expect(String(derive.run)).toContain('const candidate = process.env.CANDIDATE_RUN_ID !== ""');
  expect(String(derive.run)).toContain("the launcher and alias X are carried for P8c");
  const registry = doc.jobs.verify.steps.find((step: any) =>
    String(step.name ?? "").includes("Verify the registry serves"),
  );
  expect(String(registry.run)).toContain("dist.integrity");
  expect(String(registry.run)).toContain("DEC-317 (a17) (i)");
  const receipt = doc.jobs.verify.steps.find((step: any) => step.id === "receipt");
  expect(String(receipt.run)).toContain("tag_sha=${r.sha}");
  expect(String(receipt.run)).toContain("r.run_id !== Number(process.env.CANDIDATE_RUN_ID)");
  // Mutations: the alias is re-enabled, the integrity read is dropped, the tag falls back to M.
  const mutations: Array<[string, string, (source: string, now: any) => boolean]> = [
    [
      "the alias stage runs on a candidate release",
      verifyText().replace("    if: inputs.candidate_run_id == ''\n", ""),
      (_source, now) => now.jobs["stage-alias"]?.if === "inputs.candidate_run_id == ''",
    ],
    [
      "the platform integrity read is dropped",
      verifyText().replaceAll("dist.integrity", "dist.shasum"),
      (_source, now) => {
        const step = now.jobs.verify.steps.find((entry: any) =>
          String(entry.name ?? "").includes("Verify the registry serves"),
        );
        return String(step?.run ?? "").includes("dist.integrity");
      },
    ],
    [
      "the tag falls back to the staging head",
      verifyText().replace("tag_sha=${r.sha}", "tag_sha=${process.env.PROVEN}"),
      (_source, now) => {
        const step = now.jobs.verify.steps.find((entry: any) => entry.id === "receipt");
        return String(step?.run ?? "").includes("tag_sha=${r.sha}");
      },
    ],
  ];
  for (const [label, source, intact] of mutations) {
    expect(source, `${label} did not change the file`).not.toBe(verifyText());
    expect(intact(source, Bun.YAML.parse(source)), label).toBe(false);
  }
});

// N2 (OCTX-942): release-verify's receipt step names the tag commit from the candidate receipt,
// so it must refuse S != M against the staging run head PROVEN by name (DEC-317 (a47)).
const verifyReceiptStepRun = (source = verifyText()) => {
  const step = (Bun.YAML.parse(source) as any).jobs.verify.steps.find((entry: any) => entry.id === "receipt");
  expect(step).toBeDefined();
  return String(step?.run ?? "");
};

test("release-verify refuses S != M against PROVEN before naming the tag commit (DEC-317 (a47))", () => {
  const doc = Bun.YAML.parse(verifyText()) as any;
  const step = doc.jobs.verify.steps.find((entry: any) => entry.id === "receipt");
  expect(step.env.PROVEN).toBe("${{ steps.staging.outputs.head_sha }}");
  const run = verifyReceiptStepRun();
  // The refusal names S != M and cites DEC-317 (a47), sitting after the 40-hex sha validation and
  // before tag_sha is printed.
  expect(run).toContain("r.sha !== process.env.PROVEN");
  expect(run).toContain("S != M");
  expect(run).toContain("DEC-317 (a47)");
  expect(run.indexOf("r.sha !== process.env.PROVEN")).toBeGreaterThan(run.indexOf("!/^[0-9a-f]{40}$/.test(r.sha)"));
  expect(run.indexOf("r.sha !== process.env.PROVEN")).toBeLessThan(run.indexOf("tag_sha=${r.sha}"));
  // PROVEN reaches the node process: the step env carries it and the inline invocation passes it.
  expect(run).toContain('PROVEN="$PROVEN" node -e');

  // Mutations: neutralising the check, or dropping the S != M name or the ruling citation, makes
  // the pinned property go red.
  const properties = (source: string) => {
    const text = verifyReceiptStepRun(source);
    return {
      check: text.includes("if (r.sha !== process.env.PROVEN) die("),
      named: text.includes("S != M"),
      cites: text.includes("DEC-317 (a47)"),
    };
  };
  expect(properties(verifyText())).toEqual({ check: true, named: true, cites: true });
  const mutations: Array<[string, string, "check" | "named" | "cites"]> = [
    [
      "the S != M check is neutralised",
      verifyText().replace("if (r.sha !== process.env.PROVEN) die(", "if (false) die("),
      "check",
    ],
    [
      "the error stops naming S != M",
      verifyText().replace("S != M: the candidate receipt names commit", "the candidate receipt names commit"),
      "named",
    ],
    [
      "the error stops citing DEC-317 (a47)",
      verifyText().replace(
        "DEC-317 (a47): the release run head M MUST EQUAL the candidate commit S, and any change that must ship means a new candidate. Nothing was verified.",
        "the candidate receipt does not name the staging run head. Nothing was verified.",
      ),
      "cites",
    ],
  ];
  for (const [label, source, property] of mutations) {
    expect(source, `${label} did not change the file`).not.toBe(verifyText());
    expect(properties(source)[property], label).toBe(false);
  }
});

function runVerifyReceiptStep(opts: { proven: string; sha?: string; runText?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "octx901-receipt-"));
  try {
    mkdirSync(join(dir, "candidate-receipt-dl"));
    writeFileSync(
      join(dir, "candidate-receipt-dl", "candidate-receipt.json"),
      JSON.stringify({
        repository: REPOSITORY,
        workflow: ".github/workflows/release.yml",
        run_id: 4242,
        sha: opts.sha ?? S,
        tarballs: Array.from({ length: 8 }, () => ({})),
      }),
    );
    const output = join(dir, "github-output.txt");
    const summary = join(dir, "github-summary.txt");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const nodeBin = Bun.which("node");
    expect(nodeBin).not.toBeNull();
    const nodeDir = String(nodeBin).replace(/\/[^/]+$/, "");
    const result = spawnSync("bash", ["-e", "-c", opts.runText ?? verifyReceiptStepRun()], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${nodeDir}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: dir,
        CANDIDATE_RUN_ID: "4242",
        REPOSITORY,
        PROVEN: opts.proven,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return {
      status: result.status,
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      output: readFileSync(output, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "the release-verify receipt step, run WHOLE: equal S == M passes; S != M exits 2 naming the ruling",
  () => {
    const equal = runVerifyReceiptStep({ proven: S, sha: S });
    expect(equal.status, `${equal.stdout}\n${equal.stderr}`).toBe(0);
    expect(equal.output).toBe(`tag_sha=${S}\n`);

    const unequal = runVerifyReceiptStep({ proven: M, sha: S });
    expect(unequal.status, `${unequal.stdout}\n${unequal.stderr}`).toBe(2);
    expect(`${unequal.stdout}\n${unequal.stderr}`).toContain("S != M");
    expect(`${unequal.stdout}\n${unequal.stderr}`).toContain("DEC-317 (a47)");
    expect(unequal.output).toBe("");

    // Mutation control: neutralising the check lets the unequal pair pass through to tag_sha=S.
    const neutralised = runVerifyReceiptStep({
      proven: M,
      sha: S,
      runText: verifyReceiptStepRun().replace("if (r.sha !== process.env.PROVEN) die(", "if (false) die("),
    });
    expect(neutralised.status, `${neutralised.stdout}\n${neutralised.stderr}`).toBe(0);
    expect(neutralised.output).toBe(`tag_sha=${S}\n`);
  },
);

// OCTX-944: the three remaining candidate-route steps of release-verify.yml had never been executed
// as whole steps (verdict-context122-94e1546.md). Each runs here with the real step text in bash
// against a temp cwd and a stub `gh`, so a parse or wiring defect on the candidate route fails CI.

const verifyStepByName = (needle: string) => {
  const step = verifySteps().find((entry) => String(entry.name ?? "").includes(needle));
  expect(step, `no verify step named like ${JSON.stringify(needle)}`).toBeDefined();
  return step;
};

function stepBashEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  const nodeBin = Bun.which("node");
  expect(nodeBin).not.toBeNull();
  const nodeDir = String(nodeBin).replace(/\/[^/]+$/, "");
  return {
    PATH: `${join(dir, "bin")}:${nodeDir}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: dir,
    GH_TOKEN: "stub",
    ...extra,
  };
}

/** Run release-verify's "must retain its receipt artifact" step WHOLE with a stub gh. */
function runReceiptArtifactStep(opts: { artifacts?: string[]; fail?: boolean; runText?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "octx944-artifacts-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "gh"),
      `#!/usr/bin/env bash
if [ "\${STUB_GH_FAIL:-}" = "1" ]; then echo "gh: the artifacts read failed" >&2; exit 1; fi
printf '%s\\n' "\${STUB_ARTIFACTS:-}"
`,
      { mode: 0o755 },
    );
    const step = verifyStepByName("must retain its receipt artifact");
    const result = spawnSync("bash", ["-e", "-c", opts.runText ?? String(step.run)], {
      cwd: dir,
      encoding: "utf8",
      env: stepBashEnv(dir, {
        GITHUB_REPOSITORY: REPOSITORY,
        RUN_ID: "4242",
        STUB_ARTIFACTS: (opts.artifacts ?? []).join("\n"),
        STUB_GH_FAIL: opts.fail ? "1" : "",
      }),
    });
    return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "the receipt-artifact step, run WHOLE: present passes; absent and an unreadable read exit 2",
  () => {
    const step = verifyStepByName("must retain its receipt artifact");
    expect(step.env).toEqual({ GH_TOKEN: "${{ github.token }}", RUN_ID: "${{ inputs.run_id }}" });

    const present = runReceiptArtifactStep({ artifacts: ["npm-packages", "release-candidate-receipt"] });
    expect(present.status, `${present.stdout}\n${present.stderr}`).toBe(0);

    const absent = runReceiptArtifactStep({ artifacts: ["npm-packages"] });
    expect(absent.status, `${absent.stdout}\n${absent.stderr}`).toBe(2);
    expect(`${absent.stdout}\n${absent.stderr}`).toContain("has no release-candidate-receipt artifact");
    expect(`${absent.stdout}\n${absent.stderr}`).toContain("4242");

    const unreadable = runReceiptArtifactStep({ artifacts: [], fail: true });
    expect(unreadable.status, `${unreadable.stdout}\n${unreadable.stderr}`).toBe(2);
    expect(`${unreadable.stdout}\n${unreadable.stderr}`).toContain("could not read the artifacts of run 4242");

    // Mutation control: neutralising the presence check lets the absent fixture exit 0.
    const neutralised = runReceiptArtifactStep({
      artifacts: ["npm-packages"],
      runText: String(step.run).replace(
        "if ! printf '%s\\n' \"$artifacts\" | /usr/bin/grep -qx 'release-candidate-receipt'; then",
        "if false; then",
      ),
    });
    expect(neutralised.status, `${neutralised.stdout}\n${neutralised.stderr}`).toBe(0);
  },
  30_000,
);

/** Run release-verify's "Download the retained candidate receipt" step WHOLE with a stub gh. */
function runReceiptDownloadStep(opts: { download?: boolean; createdAt?: string; runText?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "octx944-download-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "gh"),
      `#!/usr/bin/env bash
if [ "\${STUB_DOWNLOAD:-}" = "1" ]; then
  mkdir -p candidate-receipt-dl
  printf '{}' > candidate-receipt-dl/candidate-receipt.json
  exit 0
fi
echo "gh run download: stub failure" >&2
exit 1
`,
      { mode: 0o755 },
    );
    const step = verifyStepByName("Download the retained candidate receipt");
    const result = spawnSync("bash", ["-e", "-c", opts.runText ?? String(step.run)], {
      cwd: dir,
      encoding: "utf8",
      env: stepBashEnv(dir, {
        GITHUB_REPOSITORY: REPOSITORY,
        RUN_ID: "4242",
        CREATED_AT: opts.createdAt ?? "",
        RETENTION_DAYS: "45",
        STUB_DOWNLOAD: opts.download ? "1" : "",
      }),
    });
    return {
      status: result.status,
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      downloaded: existsSync(join(dir, "candidate-receipt-dl", "candidate-receipt.json")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "the receipt-download step, run WHOLE: a downloaded receipt passes; failure names expiry, other cause, or unknown age",
  () => {
    const step = verifyStepByName("Download the retained candidate receipt");
    expect(step.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      RUN_ID: "${{ inputs.run_id }}",
      CREATED_AT: "${{ steps.staging.outputs.created_at }}",
      RETENTION_DAYS: "45",
    });
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();

    const ok = runReceiptDownloadStep({ download: true, createdAt: daysAgo(1) });
    expect(ok.status, `${ok.stdout}\n${ok.stderr}`).toBe(0);
    expect(ok.downloaded).toBe(true);
    expect(ok.stdout).toContain("candidate-receipt.json");

    const expired = runReceiptDownloadStep({ download: false, createdAt: daysAgo(46) });
    expect(expired.status, `${expired.stdout}\n${expired.stderr}`).toBe(2);
    expect(expired.stdout).toContain("has EXPIRED");
    expect(expired.stdout).toContain("46 day(s)");

    const fresh = runReceiptDownloadStep({ download: false, createdAt: daysAgo(3) });
    expect(fresh.status, `${fresh.stdout}\n${fresh.stderr}`).toBe(2);
    expect(fresh.stdout).toContain("for a reason other than expiry");
    expect(fresh.stdout).toContain("3 day(s)");

    const unknown = runReceiptDownloadStep({ download: false, createdAt: "not-a-date" });
    expect(unknown.status, `${unknown.stdout}\n${unknown.stderr}`).toBe(2);
    expect(unknown.stdout).toContain("age could not be read");

    // Mutation control: making the expiry branch unreachable moves the expired fixture to the
    // other-cause message, so the message assertions above are the expiry branch's proof.
    const noExpiryBranch = runReceiptDownloadStep({
      download: false,
      createdAt: daysAgo(46),
      runText: String(step.run).replace('elif [ "$age_days" -ge "$RETENTION_DAYS" ]; then', "elif false; then"),
    });
    expect(noExpiryBranch.status, `${noExpiryBranch.stdout}\n${noExpiryBranch.stderr}`).toBe(2);
    expect(noExpiryBranch.stdout).not.toContain("has EXPIRED");
    expect(noExpiryBranch.stdout).toContain("for a reason other than expiry");
  },
  30_000,
);

const deriveStep = () => {
  const step = (Bun.YAML.parse(verifyText()) as any).jobs.verify.steps.find((entry: any) => entry.id === "derive");
  expect(step).toBeDefined();
  return step;
};

/** Run release-verify's "Derive the staged set" step WHOLE in a temp cwd with a package.json fixture. */
function runDeriveStep(opts: {
  candidateRunId: string;
  launcherRc?: string;
  extraTarballs?: string[];
  omitPlatform?: string;
  runText?: string;
}) {
  const dir = mkdtempSync(join(tmpdir(), "octx944-derive-"));
  try {
    const pkg = {
      name: "@opum-ai/context",
      version: VERSION,
      optionalDependencies: Object.fromEntries(PLATFORMS.map((p) => [`@opum-ai/context-${p}`, VERSION])),
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    mkdirSync(join(dir, "dist-npm"));
    for (const platform of PLATFORMS) {
      if (platform === opts.omitPlatform) continue;
      writeFileSync(join(dir, "dist-npm", `opum-ai-context-${platform}-${VERSION}.tgz`), "");
    }
    for (const name of opts.extraTarballs ?? []) writeFileSync(join(dir, "dist-npm", name), "");
    const output = join(dir, "github-output.txt");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-e", "-c", opts.runText ?? String(deriveStep().run)], {
      cwd: dir,
      encoding: "utf8",
      env: stepBashEnv(dir, {
        LAUNCHER_RC: opts.launcherRc ?? "1",
        CANDIDATE_RUN_ID: opts.candidateRunId,
        GITHUB_OUTPUT: output,
      }),
    });
    const stagedFile = join(dir, "staged-tarballs.txt");
    return {
      status: result.status,
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      output: readFileSync(output, "utf8"),
      staged: existsSync(stagedFile) ? readFileSync(stagedFile, "utf8").trim().split("\n") : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "the derive step, run WHOLE: candidate branch derives six platforms only; ordinary branch adds launcher X-rc.N",
  () => {
    const step = deriveStep();
    expect(step.env).toEqual({
      LAUNCHER_RC: "${{ inputs.launcher_rc }}",
      CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
    });

    const platformTarballs = PLATFORMS.map((platform) => `./dist-npm/opum-ai-context-${platform}-${VERSION}.tgz`);
    const candidate = runDeriveStep({ candidateRunId: "4242" });
    expect(candidate.status, `${candidate.stdout}\n${candidate.stderr}`).toBe(0);
    expect(candidate.staged).toEqual(platformTarballs);
    expect(candidate.output).toBe(`launcher_version=${VERSION}\n`);
    expect(candidate.stdout).toContain("6 platform package(s) staged at 1.0.0 from a stored candidate");

    const ordinary = runDeriveStep({ candidateRunId: "", extraTarballs: [`opum-ai-context-${VERSION}-rc.1.tgz`] });
    expect(ordinary.status, `${ordinary.stdout}\n${ordinary.stderr}`).toBe(0);
    expect(ordinary.staged).toEqual([...platformTarballs, `./dist-npm/opum-ai-context-${VERSION}-rc.1.tgz`]);
    expect(ordinary.output).toBe(`launcher_version=${VERSION}-rc.1\n`);
    expect(ordinary.stdout).toContain("package(s) staged by this release");

    // The candidate branch requires NO launcher tarball: a missing platform refuses by name.
    const missing = runDeriveStep({ candidateRunId: "4242", omitPlatform: "win32-x64" });
    expect(missing.status, `${missing.stdout}\n${missing.stderr}`).toBe(2);
    expect(missing.stderr).toContain("opum-ai-context-win32-x64-1.0.0.tgz");
    expect(missing.staged).toBeNull();

    // Mutation control: forcing the candidate flag false makes the candidate fixture demand the
    // launcher tarball (absent here), proving the passing case is what exercised that branch.
    const forcedOrdinary = runDeriveStep({
      candidateRunId: "4242",
      runText: String(step.run).replace(
        'const candidate = process.env.CANDIDATE_RUN_ID !== "";',
        "const candidate = false;",
      ),
    });
    expect(forcedOrdinary.status, `${forcedOrdinary.stdout}\n${forcedOrdinary.stderr}`).toBe(2);
    expect(forcedOrdinary.stderr).toContain(`opum-ai-context-${VERSION}-rc.1.tgz`);
  },
  30_000,
);

test("the declaration check's job name is the PARSED release.yml's stage-candidate job", () => {
  const doc = Bun.YAML.parse(releaseText()) as any;
  expect(doc.jobs["stage-candidate"].name).toBe(CANDIDATE_STAGE_JOB_NAME);
});

const DECLARATION_JQ =
  "/usr/bin/jq '{total_count: (.[0].total_count // 0), jobs: ([.[] | .jobs[]])}' staging-jobs-pages.json > staging-jobs.json";

/**
 * Run the REAL declaration step text in a temp cwd with a stub `gh` that answers BY ARGUMENT
 * (the run URL prints the run JSON; the jobs URL prints the pages), the real
 * check-candidate-declaration.mjs and an empty GITHUB_OUTPUT. Nothing is pre-seeded: the step's
 * own run-record fetch is exercised. Returns the process result and the GITHUB_OUTPUT contents.
 */
function runDeclarationStep({
  runText,
  pages,
  runJson,
  candidateRunId = "",
  failRun = false,
}: {
  runText: string;
  pages: unknown;
  runJson: unknown;
  candidateRunId?: string;
  failRun?: boolean;
}): { status: number | null; stdout: string; stderr: string; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "octx901-declaration-"));
  try {
    mkdirSync(join(dir, "scripts"));
    for (const file of ["check-candidate-declaration.mjs", "is-main.mjs"]) {
      writeFileSync(join(dir, "scripts", file), readFileSync(join(import.meta.dir, "..", "scripts", file)));
    }
    const pagesFile = join(dir, "pages.json");
    writeFileSync(pagesFile, JSON.stringify(pages));
    const runFile = join(dir, "run.json");
    writeFileSync(runFile, JSON.stringify(runJson));
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "gh"),
      `#!/usr/bin/env bash
case "$*" in
  "api repos/opum-ai/opum-context/actions/runs/1")
    if [ "\${DECL_FAIL_RUN:-}" = "1" ]; then echo "the run fetch failed" >&2; exit 1; fi
    cat "${runFile}" ;;
  "api --paginate --slurp repos/opum-ai/opum-context/actions/runs/1/jobs?filter=all&per_page=100")
    cat "${pagesFile}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 97 ;;
esac
`,
      { mode: 0o755 },
    );
    const output = join(dir, "github-output.txt");
    writeFileSync(output, "");
    const nodeBin = Bun.which("node");
    expect(nodeBin).not.toBeNull();
    const nodeDir = String(nodeBin).replace(/\/[^/]+$/, "");
    const result = spawnSync("bash", ["-e", "-c", runText], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${join(dir, "bin")}:${nodeDir}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        HOME: dir,
        GH_TOKEN: "stub",
        RUN_ID: "1",
        REPOSITORY: "opum-ai/opum-context",
        CANDIDATE_RUN_ID: candidateRunId,
        GITHUB_OUTPUT: output,
        DECL_FAIL_RUN: failRun ? "1" : "",
      },
    });
    return {
      status: result.status,
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      output: readFileSync(output, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const declarationStepDoc = () => {
  const doc = Bun.YAML.parse(verifyText()) as any;
  const step = doc.jobs.verify.steps.find((entry: any) => entry.id === "declaration");
  expect(step).toBeDefined();
  return step;
};

test("the declaration step is bash with pipefail and the exact jq combine (text only)", () => {
  const step = declarationStepDoc();
  expect(step.shell).toBe("bash");
  // A line, not a substring: a run text that merely contains the words is not pipefail.
  expect(String(step.run).split("\n")).toContain("set -euo pipefail");
  expect(step.env).toEqual({
    GH_TOKEN: "${{ github.token }}",
    RUN_ID: "${{ inputs.run_id }}",
    REPOSITORY: "${{ github.repository }}",
    CANDIDATE_RUN_ID: "${{ inputs.candidate_run_id }}",
  });
  // The exact combine line, not a vacuous "total_count" substring.
  expect(String(step.run)).toContain(DECLARATION_JQ);
});

// The whole-step tests SPAWN bash to run the real step text. The Windows runner has no
// `spawnSync("bash")` that executes this (status undefined, error null), so they are skipped
// visibly there; the step's text and env are pinned by the plain test above, which runs everywhere.
test.skipIf(process.platform === "win32")(
  "the declaration step, run WHOLE, refuses a success job with no declared id",
  () => {
    const step = declarationStepDoc();
    const result = runDeclarationStep({
      runText: String(step.run),
      pages: [
        {
          total_count: 1,
          jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "success", run_attempt: 1 }],
        },
      ],
      runJson: { run_attempt: 1, status: "completed" },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(result.stderr).toContain("staged a stored candidate");
    expect(result.output).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "the declaration step, run WHOLE, accepts a TWO-PAGE all-skipped payload (the multi-page combine)",
  () => {
    const step = declarationStepDoc();
    const result = runDeclarationStep({
      runText: String(step.run),
      pages: [
        { total_count: 2, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 1 }] },
        { total_count: 2, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 2 }] },
      ],
      runJson: { run_attempt: 2, status: "completed" },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.output).toBe("declared=not-declared\n");
  },
);

test.skipIf(process.platform === "win32")(
  "the declaration step, run WHOLE, refuses a TWO-PAGE payload whose total_count exceeds the jobs",
  () => {
    const step = declarationStepDoc();
    const result = runDeclarationStep({
      runText: String(step.run),
      pages: [
        { total_count: 3, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 1 }] },
        { total_count: 3, jobs: [] },
      ],
      runJson: { run_attempt: 3, status: "completed" },
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
    expect(result.stderr).toContain("truncated read");
    expect(result.output).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "the declaration step, run WHOLE, refuses a FAILED run-record fetch (B-1)",
  () => {
    const step = declarationStepDoc();
    const result = runDeclarationStep({
      runText: String(step.run),
      pages: [],
      runJson: { run_attempt: 1, status: "completed" },
      failRun: true,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2);
    expect(result.stdout).toContain("could not read the run record");
    expect(result.output).toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "MUTATIONS: the jq total_count-from-jobs hides the short read; the .[0]-only combine drops page 2",
  () => {
    const step = declarationStepDoc();
    const base = String(step.run);
    // A jq that computes total_count FROM the summed jobs makes the script's guard a no-op.
    const summed = base.replace(
      DECLARATION_JQ,
      "/usr/bin/jq '{total_count: ([.[] | .jobs[]] | length), jobs: ([.[] | .jobs[]])}' staging-jobs-pages.json > staging-jobs.json",
    );
    expect(summed).not.toBe(base);
    const shortPages = [
      { total_count: 3, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 1 }] },
      { total_count: 3, jobs: [] },
    ];
    const hidden = runDeclarationStep({
      runText: summed,
      pages: shortPages,
      runJson: { run_attempt: 3, status: "completed" },
    });
    expect(hidden.status, `${hidden.stdout}\n${hidden.stderr}`).toBe(0);
    expect(hidden.output).toBe("declared=not-declared\n");
    // A .[0]-only combine drops page 2, so the two-page accept case becomes a short read.
    const firstPageOnly = base.replace(
      DECLARATION_JQ,
      "/usr/bin/jq '{total_count: .[0].total_count, jobs: .[0].jobs}' staging-jobs-pages.json > staging-jobs.json",
    );
    expect(firstPageOnly).not.toBe(base);
    const dropped = runDeclarationStep({
      runText: firstPageOnly,
      pages: [
        { total_count: 2, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 1 }] },
        { total_count: 2, jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "skipped", run_attempt: 2 }] },
      ],
      runJson: { run_attempt: 2, status: "completed" },
    });
    expect(dropped.status, `${dropped.stdout}\n${dropped.stderr}`).not.toBe(0);
    expect(dropped.stderr).toContain("truncated read");
  },
);

test("the declaration check's CLI main() runs: success/empty refuses, declared passes, skipped/empty is not-declared", () => {
  const dir = mkdtempSync(join(tmpdir(), "octx901-decl-declaration-"));
  try {
    const cli = join(import.meta.dir, "..", "scripts", "check-candidate-declaration.mjs");
    const runFile = join(dir, "run.json");
    writeFileSync(runFile, JSON.stringify({ run_attempt: 1, status: "completed" }));
    const runCli = (conclusion: string, id: string) => {
      const file = join(dir, "jobs.json");
      writeFileSync(
        file,
        JSON.stringify({
          total_count: 1,
          jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion, run_attempt: 1 }],
        }),
      );
      return spawnSync(process.execPath, [cli, "--jobs-json", file, "--run-json", runFile, "--candidate-run-id", id], {
        encoding: "utf8",
      });
    };
    const refused = runCli("success", "");
    expect(refused.status).toBe(1);
    expect(String(refused.stderr)).toContain("staged a stored candidate");
    const declared = runCli("success", "4242");
    expect(declared.status).toBe(0);
    expect(declared.stdout.trim()).toBe("declared");
    const ordinary = runCli("skipped", "");
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout.trim()).toBe("not-declared");
    // N-2: the run record is a required, readable input.
    const jobsFile = join(dir, "jobs.json");
    writeFileSync(
      jobsFile,
      JSON.stringify({
        total_count: 1,
        jobs: [{ id: 0, name: CANDIDATE_STAGE_JOB_NAME, conclusion: "success", run_attempt: 1 }],
      }),
    );
    const missingRun = spawnSync(process.execPath, [cli, "--jobs-json", jobsFile, "--candidate-run-id", ""], {
      encoding: "utf8",
    });
    expect(missingRun.status).toBe(2);
    const unreadableRun = spawnSync(
      process.execPath,
      [cli, "--jobs-json", jobsFile, "--run-json", join(dir, "no-such-run.json"), "--candidate-run-id", ""],
      { encoding: "utf8" },
    );
    expect(unreadableRun.status).toBe(1);
    expect(String(unreadableRun.stderr)).toContain("run record is unreadable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release-verify validates candidate_run_id as numeric in its FIRST step", () => {
  const doc = Bun.YAML.parse(verifyText()) as any;
  const first = doc.jobs.verify.steps[0];
  expect(first.env?.CANDIDATE_RUN_ID).toBe("${{ inputs.candidate_run_id }}");
  expect(String(first.run)).toContain("candidate_run_id must be a plain positive integer");
  expect(String(first.run)).toContain("exit 2");
});

test("N5: deleting an exit 1 or the plain-version regex in the stage-candidate path goes red", () => {
  const base = releaseText();
  const noExit = base.replace(
    '              echo "::error::${name} has no readable plain latest. DEC-317 (a17) (iii) / DEC-325 (a1): all seven @opum-ai/context names carry a 0.0.0 reservation stub (plain latest) before a candidate is staged; a first publish would otherwise set latest to the candidate. Refusing; nothing was staged."\n              exit 1\n',
    '              echo "::error::${name} has no readable plain latest. DEC-317 (a17) (iii) / DEC-325 (a1): all seven @opum-ai/context names carry a 0.0.0 reservation stub (plain latest) before a candidate is staged; a first publish would otherwise set latest to the candidate. Refusing; nothing was staged."\n',
  );
  expect(noExit).not.toBe(base);
  expect(workflowProblems(noExit).join("\n")).toMatch(/run text is not byte for byte its pinned text/);
  const noRegex = base.replace('if ! [[ "$latest" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]; then', "if false; then");
  expect(noRegex).not.toBe(base);
  expect(workflowProblems(noRegex).join("\n")).toMatch(/run text is not byte for byte its pinned text/);
});
