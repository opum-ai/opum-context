import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bindTarball,
  buildPromotionPlan,
  formatOutput,
  npmViewArgs,
  OUTPUT_DELIMITER,
  PACKAGE_NAMES,
  RECORD_KIND,
  readLatestTag,
  readVersionIntegrity,
  restoreLine,
  verifyStoredCandidateProblems,
} from "../scripts/release-promote-plan.mjs";

/**
 * OCTX-865 unit tests for scripts/release-promote-plan.mjs: every decision the credential-free
 * plan job makes, with an injected `npm view` runner and an injected clock (no network). Red and
 * green cases for AC1 (alias_integrity is the binding), AC2 (prior latest recorded before any
 * move; restore lines printed, never executed), the registry-platform check and the consumer read.
 */

const VERSION = "1.0.0";
const S = "b".repeat(40);
const CANDIDATE_RUN_ID = "654321";
const RC = "4";
const LAUNCHER = "@opum-ai/context";
const ALIAS = "@opum-ai/lore";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const REGISTRY_PINS = ["--registry=https://registry.npmjs.org/", "--@opum-ai:registry=https://registry.npmjs.org/"];
const NOW = new Date("2026-12-20T12:00:00.000Z");

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function candidateFixture() {
  const dir = tmp("octx865-candidate-");
  const names = [...PLATFORMS.map((platform) => `${LAUNCHER}-${platform}`), LAUNCHER, ALIAS];
  const rows = [];
  const integrities: Record<string, string> = {};
  for (const name of names) {
    const bytes = Buffer.from(`candidate bytes for ${name}@${VERSION}\n`);
    const filename = `${name.replace(/^@/, "").replace("/", "-")}-${VERSION}.tgz`;
    writeFileSync(join(dir, filename), bytes);
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    integrities[name] = integrity;
    rows.push({ name, version: VERSION, filename, integrity, attestation_id: "att-candidate" });
  }
  const receipt = {
    repository: "opum-ai/opum-context",
    workflow: ".github/workflows/release.yml",
    run_id: Number(CANDIDATE_RUN_ID),
    run_attempt: 1,
    ref: "refs/heads/dev",
    sha: S,
    rc: Number(RC),
    tarballs: rows,
  };
  return { dir, receipt, integrities };
}

const verifyInputs = (fixture: ReturnType<typeof candidateFixture>, over: Record<string, unknown> = {}) => ({
  dir: fixture.dir,
  repository: "opum-ai/opum-context",
  version: VERSION,
  launcherVersion: VERSION,
  candidateRunId: CANDIDATE_RUN_ID,
  gateSha: S,
  releaseSha: S,
  launcherRc: RC,
  aliasIntegrity: fixture.integrities[ALIAS],
  launcherIntegrity: fixture.integrities[LAUNCHER],
  ...over,
});

interface View {
  status: number;
  stdout?: string;
  stderr?: string;
}

/** An injected npm runner: a keyed table plus a call log, so no network and no host npm is touched. */
function fakeNpm(views: Record<string, View>) {
  const calls: string[] = [];
  const run = (args: string[]) => {
    calls.push(args.join(" "));
    const [sub, spec, field] = args;
    if (sub !== "view" || spec === undefined || field === undefined) return { status: 0, stdout: "", stderr: "" };
    const found = views[`${spec}|${field}`];
    if (found !== undefined) return { status: found.status, stdout: found.stdout ?? "", stderr: found.stderr ?? "" };
    return { status: 1, stdout: "", stderr: "npm error code E404\nnpm error No match found for version" };
  };
  return { run, calls, views };
}

function promoteViews(fixture: ReturnType<typeof candidateFixture>, over: Record<string, View> = {}) {
  const views: Record<string, View> = {};
  for (const platform of PLATFORMS) {
    const name = `${LAUNCHER}-${platform}`;
    views[`${name}@${VERSION}|dist.integrity`] = { status: 0, stdout: `${fixture.integrities[name]}\n` };
  }
  for (const name of PACKAGE_NAMES) {
    views[`${name}|dist-tags.latest`] = { status: 0, stdout: `${name === ALIAS ? "0.6.0" : "0.0.0"}\n` };
  }
  // The launcher X is absent from the registry (a 404 on the version read): stage needed.
  views[`${LAUNCHER}@${VERSION}|dist.integrity`] = {
    status: 1,
    stdout: "",
    stderr: "npm error code E404\nnpm error No match found for version",
  };
  return { ...views, ...over };
}

function aliasViews(fixture: ReturnType<typeof candidateFixture>, over: Record<string, View> = {}) {
  const views: Record<string, View> = {
    [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: `${VERSION}\n` },
    [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${fixture.integrities[LAUNCHER]}\n` },
    [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` },
    [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "0.6.0\n" },
    [`${ALIAS}@${VERSION}|dist.integrity`]: {
      status: 1,
      stdout: "",
      stderr: "npm error code E404\nnpm error No match found for version",
    },
  };
  return { ...views, ...over };
}

describe("release-promote-plan: candidate verification and gate bindings", () => {
  test("green: the stored candidate, eight re-hashed tarballs and every gate binding agree", () => {
    const fixture = candidateFixture();
    expect(verifyStoredCandidateProblems(fixture.receipt, verifyInputs(fixture))).toEqual([]);
  });

  test("red: each binding refuses by name", () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["M != S", { releaseSha: "c".repeat(40) }, /DEC-317 \(a47\): M MUST EQUAL S/],
      ["gate sha malformed", { gateSha: "nope", releaseSha: "nope" }, /not 40 lowercase hex/],
      ["rc launcher version", { launcherVersion: `${VERSION}-rc.1` }, /no X-rc\.N launcher/],
      ["version malformed", { version: "1.0", launcherVersion: "1.0" }, /not an X\.Y\.Z/],
      ["candidate run id", { candidateRunId: "999" }, /not the requested 999|not the gate candidate_run_id/],
      ["launcher rc", { launcherRc: "5" }, /launcher_rc|rc/],
      [
        "gate sha differs from receipt sha",
        { gateSha: "d".repeat(40), releaseSha: "d".repeat(40) },
        /is not the gate sha/,
      ],
      ["alias integrity differs from receipt row", { aliasIntegrity: `sha512-${"A".repeat(86)}==` }, /alias_integrity/],
      [
        "launcher integrity differs from receipt row",
        { launcherIntegrity: `sha512-${"A".repeat(86)}==` },
        /launcher_integrity/,
      ],
      ["alias integrity malformed", { aliasIntegrity: "sha256-abc" }, /not a sha512 npm integrity/],
    ];
    for (const [label, over, expected] of cases) {
      const fixture = candidateFixture();
      const problems = verifyStoredCandidateProblems(fixture.receipt, verifyInputs(fixture, over));
      expect(problems.length, label).toBeGreaterThan(0);
      expect(problems.join("\n"), label).toMatch(expected);
    }
    const fixture = candidateFixture();
    const tampered = candidateFixture();
    const file = join(tampered.dir, `opum-ai-lore-${VERSION}.tgz`);
    writeFileSync(file, "tampered bytes");
    const problems = verifyStoredCandidateProblems(tampered.receipt, verifyInputs(tampered));
    expect(problems.join("\n")).toMatch(/hashes to .* not the receipt's integrity/);
    expect(verifyStoredCandidateProblems(fixture.receipt, verifyInputs(fixture))).toEqual([]);
  });
});

describe("release-promote-plan: promote plan, prior-latest record and restore lines", () => {
  test("green: six platforms verified, eight prior latest recorded before any move, both registry flags on every read", () => {
    const fixture = candidateFixture();
    const npm = fakeNpm(promoteViews(fixture));
    const plan = buildPromotionPlan({
      phase: "promote",
      version: VERSION,
      receipt: fixture.receipt,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
      run: npm.run,
      now: () => NOW,
    });
    expect(plan.ok, plan.ok ? "" : plan.problems.join("\n")).toBe(true);
    if (!plan.ok) return;
    expect(plan.stageNeeded).toBe(true);
    expect(plan.record.kind).toBe(RECORD_KIND);
    expect(plan.record.phase).toBe("promote");
    expect(plan.record.packages.map((entry) => entry.name)).toEqual([...PACKAGE_NAMES]);
    expect(plan.record.packages).toHaveLength(8);
    expect(plan.record.packages.find((entry) => entry.name === ALIAS)?.priorLatest).toBe("0.6.0");
    expect(plan.record.recordedAt).toBe(NOW.toISOString());
    expect(plan.priorLatestLines.split("\n")).toHaveLength(8);
    expect(plan.restoreLines).toHaveLength(8);
    expect(plan.restoreLines).toEqual(plan.record.packages.map((entry) => entry.restore));
    expect(plan.restoreLines[0]).toBe(
      `npm dist-tag add "${PACKAGE_NAMES[0]}@0.0.0" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
    );
    expect(plan.outputs.stage_needed).toBe("true");
    expect((plan.outputs.platform_integrities ?? "").split(" ")).toHaveLength(6);
    expect(plan.outputs.prior_latest_lines).toBe(plan.priorLatestLines);
    // Every registry read is npm view with both flags; no write command is issued by plan.
    expect(npm.calls.length).toBe(6 + 8 + 1);
    for (const call of npm.calls) {
      expect(call.startsWith("view "), call).toBe(true);
      for (const flag of REGISTRY_PINS) expect(call, call).toContain(flag);
    }
    // The restore line is PRINTED text only; the plan issues no npm dist-tag add.
    expect(npm.calls.join("\n")).not.toMatch(/dist-tag add|stage publish|unpublish/);
  });

  test("red: a platform integrity mismatch or absence refuses BEFORE any dist-tag move", () => {
    const fixture = candidateFixture();
    const mismatch = fakeNpm(
      promoteViews(fixture, {
        [`${LAUNCHER}-linux-x64@${VERSION}|dist.integrity`]: { status: 0, stdout: `sha512-${"Z".repeat(86)}==\n` },
      }),
    );
    const wrong = buildPromotionPlan({
      phase: "promote",
      version: VERSION,
      receipt: fixture.receipt,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
      run: mismatch.run,
      now: () => NOW,
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.problems.join("\n")).toMatch(/not the candidate receipt integrity/);

    const absent = fakeNpm(
      promoteViews(fixture, {
        [`${LAUNCHER}-linux-x64@${VERSION}|dist.integrity`]: { status: 0, stdout: "" },
      }),
    );
    const missing = buildPromotionPlan({
      phase: "promote",
      version: VERSION,
      receipt: fixture.receipt,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
      run: absent.run,
      now: () => NOW,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.problems.join("\n")).toMatch(/is not live on the registry/);
    // OCTX-1000: a staged, unapproved version reads exactly like this; the refusal names the package.
    if (!missing.ok) {
      expect(missing.problems.join("\n")).toContain(`${LAUNCHER}-linux-x64@${VERSION} is not live on the registry`);
      expect(missing.problems.join("\n")).toContain("the operator approves it on npmjs.com first");
    }

    const unreadable = fakeNpm(
      promoteViews(fixture, {
        [`${LAUNCHER}-linux-x64@${VERSION}|dist.integrity`]: { status: 1, stdout: "", stderr: "HTTP 500" },
      }),
    );
    const broken = buildPromotionPlan({
      phase: "promote",
      version: VERSION,
      receipt: fixture.receipt,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
      run: unreadable.run,
      now: () => NOW,
    });
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.problems.join("\n")).toMatch(/could not read/);
  });

  test("red: a missing, malformed, release-equal or already-live prior latest refuses", () => {
    const fixture = candidateFixture();
    const cases: Array<[string, Record<string, View>, RegExp]> = [
      ["no latest", { [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "" } }, /has no readable latest/],
      [
        "non-plain latest",
        { [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: "next\n" } },
        /not a plain X\.Y\.Z release/,
      ],
      [
        "latest already the release",
        { [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` } },
        /already reads 1\.0\.0/,
      ],
      [
        "launcher X already on the registry",
        { [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${fixture.integrities[LAUNCHER]}\n` } },
        /already on the registry/,
      ],
      [
        "npm view unreadable",
        { [`${LAUNCHER}|dist-tags.latest`]: { status: 1, stdout: "", stderr: "HTTP 500" } },
        /could not read/,
      ],
    ];
    for (const [label, over, expected] of cases) {
      const plan = buildPromotionPlan({
        phase: "promote",
        version: VERSION,
        receipt: fixture.receipt,
        launcherIntegrity: fixture.integrities[LAUNCHER],
        aliasIntegrity: fixture.integrities[ALIAS],
        run: fakeNpm(promoteViews(fixture, over)).run,
        now: () => NOW,
      });
      expect(plan.ok, label).toBe(false);
      if (!plan.ok) expect(plan.problems.join("\n"), label).toMatch(expected);
    }
  });
});

describe("release-promote-plan: alias plan and the consumer-side read", () => {
  test("green: consumer read confirms @opum-ai/context@X resolves; only the alias prior latest is recorded", () => {
    const fixture = candidateFixture();
    const npm = fakeNpm(aliasViews(fixture));
    const plan = buildPromotionPlan({
      phase: "alias",
      version: VERSION,
      receipt: fixture.receipt,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
      run: npm.run,
      now: () => NOW,
    });
    expect(plan.ok, plan.ok ? "" : plan.problems.join("\n")).toBe(true);
    if (!plan.ok) return;
    expect(plan.stageNeeded).toBe(true);
    expect(plan.record.phase).toBe("alias");
    expect(plan.record.packages).toEqual([
      {
        name: ALIAS,
        priorLatest: "0.6.0",
        restore: restoreLine(ALIAS, "0.6.0"),
      },
    ]);
    expect(plan.priorLatestLines).toBe(`${ALIAS}\t0.6.0`);
    expect(plan.restoreLines).toEqual([restoreLine(ALIAS, "0.6.0")]);
    for (const call of npm.calls) {
      expect(call.startsWith("view "), call).toBe(true);
      for (const flag of REGISTRY_PINS) expect(call, call).toContain(flag);
    }
    expect(npm.calls.join("\n")).not.toMatch(/dist-tag add|stage publish|unpublish/);
  });

  test("red: a failing consumer-side read NEVER stages the alias", () => {
    const fixture = candidateFixture();
    const cases: Array<[string, Record<string, View>, RegExp]> = [
      [
        "version absent",
        { [`${LAUNCHER}@${VERSION}|version`]: { status: 1, stdout: "", stderr: "npm error code E404" } },
        // OCTX-1000: a launcher X that is only staged reads like this.
        /does not resolve for a consumer.*the operator approves it on npmjs\.com first/,
      ],
      [
        "version differs",
        { [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: "0.15.1\n" } },
        /does not resolve for a consumer/,
      ],
      [
        "integrity differs",
        { [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `sha512-${"Z".repeat(86)}==\n` } },
        /does not resolve to the qualified bytes/,
      ],
      [
        "latest differs",
        { [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: "0.15.1\n" } },
        /does not resolve at latest/,
      ],
      [
        "read fails",
        { [`${LAUNCHER}|dist-tags.latest`]: { status: 1, stdout: "", stderr: "HTTP 500" } },
        /consumer-side read of @opum-ai\/context latest failed/,
      ],
    ];
    for (const [label, over, expected] of cases) {
      const plan = buildPromotionPlan({
        phase: "alias",
        version: VERSION,
        receipt: fixture.receipt,
        launcherIntegrity: fixture.integrities[LAUNCHER],
        aliasIntegrity: fixture.integrities[ALIAS],
        run: fakeNpm(aliasViews(fixture, over)).run,
        now: () => NOW,
      });
      expect(plan.ok, label).toBe(false);
      if (!plan.ok) expect(plan.problems.join("\n"), label).toMatch(expected);
    }
  });

  test("red: alias X already on the registry, or a bad prior latest, refuses", () => {
    const fixture = candidateFixture();
    const cases: Array<[string, Record<string, View>, RegExp]> = [
      [
        "alias X already present",
        { [`${ALIAS}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${fixture.integrities[ALIAS]}\n` } },
        /already on the registry/,
      ],
      [
        "alias latest is the release",
        { [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` } },
        /already reads 1\.0\.0/,
      ],
      [
        "alias latest not plain",
        { [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "latest-next\n" } },
        /not a plain X\.Y\.Z release/,
      ],
      ["alias latest missing", { [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "" } }, /has no readable latest/],
    ];
    for (const [label, over, expected] of cases) {
      const plan = buildPromotionPlan({
        phase: "alias",
        version: VERSION,
        receipt: fixture.receipt,
        launcherIntegrity: fixture.integrities[LAUNCHER],
        aliasIntegrity: fixture.integrities[ALIAS],
        run: fakeNpm(aliasViews(fixture, over)).run,
        now: () => NOW,
      });
      expect(plan.ok, label).toBe(false);
      if (!plan.ok) expect(plan.problems.join("\n"), label).toMatch(expected);
    }
  });
});

describe("release-promote-plan: bind the one tarball to the receipt row and the gate integrity (AC1)", () => {
  test("green: promote binds the launcher X and alias binds the alias X to their gate integrities", () => {
    const fixture = candidateFixture();
    const promote = bindTarball({
      phase: "promote",
      version: VERSION,
      receipt: fixture.receipt,
      dir: fixture.dir,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
    });
    expect(promote.ok).toBe(true);
    if (promote.ok) {
      expect(promote.tarballBasename).toBe(`opum-ai-context-${VERSION}.tgz`);
      expect(promote.tarballSha512).toBe(fixture.integrities[LAUNCHER] ?? "");
      expect(promote.targetName).toBe(LAUNCHER);
    }
    const alias = bindTarball({
      phase: "alias",
      version: VERSION,
      receipt: fixture.receipt,
      dir: fixture.dir,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
    });
    expect(alias.ok).toBe(true);
    if (alias.ok) {
      expect(alias.tarballBasename).toBe(`opum-ai-lore-${VERSION}.tgz`);
      expect(alias.tarballSha512).toBe(fixture.integrities[ALIAS] ?? "");
    }
  });

  test("red: a tarball whose sha512 is not the gate alias_integrity, or a receipt row mismatch, refuses", () => {
    const fixture = candidateFixture();
    const other = `sha512-${"Z".repeat(86)}==`;
    const wrongGate = bindTarball({
      phase: "alias",
      version: VERSION,
      receipt: fixture.receipt,
      dir: fixture.dir,
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: other,
    });
    expect(wrongGate.ok).toBe(false);
    if (!wrongGate.ok) expect(wrongGate.problems.join("\n")).toMatch(/hashes to|is not the gate alias_integrity/);

    const tampered = candidateFixture();
    writeFileSync(join(tampered.dir, `opum-ai-lore-${VERSION}.tgz`), "tampered");
    const tamperedResult = bindTarball({
      phase: "alias",
      version: VERSION,
      receipt: tampered.receipt,
      dir: tampered.dir,
      launcherIntegrity: tampered.integrities[LAUNCHER],
      aliasIntegrity: tampered.integrities[ALIAS],
    });
    expect(tamperedResult.ok).toBe(false);
    if (!tamperedResult.ok) expect(tamperedResult.problems.join("\n")).toMatch(/hashes to/);

    const missing = bindTarball({
      phase: "alias",
      version: VERSION,
      receipt: fixture.receipt,
      dir: tmp("octx865-empty-"),
      launcherIntegrity: fixture.integrities[LAUNCHER],
      aliasIntegrity: fixture.integrities[ALIAS],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.problems.join("\n")).toMatch(/could not read/);

    const badPhase = bindTarball({ phase: "finalize", version: VERSION, receipt: fixture.receipt, dir: fixture.dir });
    expect(badPhase.ok).toBe(false);
    if (!badPhase.ok) expect(badPhase.problems.join("\n")).toMatch(/not promote or alias/);
  });
});

describe("release-promote-plan: small readers and output formatting", () => {
  test("readVersionIntegrity distinguishes absent, present and unreadable; readLatestTag refuses multi-line", () => {
    expect(readVersionIntegrity("@opum-ai/lore", VERSION, () => ({ status: 0, stdout: "", stderr: "" }))).toEqual({
      ok: true,
      present: false,
    });
    expect(
      readVersionIntegrity("@opum-ai/lore", VERSION, () => ({
        status: 1,
        stdout: "",
        stderr: "npm error code E404\nnpm error No match found for version",
      })),
    ).toEqual({ ok: true, present: false });
    const integrity = `sha512-${"A".repeat(86)}==`;
    expect(
      readVersionIntegrity("@opum-ai/lore", VERSION, () => ({ status: 0, stdout: `${integrity}\n`, stderr: "" })),
    ).toEqual({ ok: true, present: true, integrity });
    expect(
      readVersionIntegrity("@opum-ai/lore", VERSION, () => ({ status: 1, stdout: "", stderr: "HTTP 500" })).ok,
    ).toBe(false);
    expect(
      readVersionIntegrity("@opum-ai/lore", VERSION, () => ({ status: 0, stdout: "sha256-abc\n", stderr: "" })).ok,
    ).toBe(false);
    expect(readLatestTag("@opum-ai/lore", () => ({ status: 0, stdout: "1.0.0\n0.9.0\n", stderr: "" })).ok).toBe(false);
    expect(readLatestTag("@opum-ai/lore", () => ({ status: 0, stdout: "0.6.0\n", stderr: "" }))).toEqual({
      ok: true,
      value: "0.6.0",
    });
  });

  test("restoreLine/formatOutput exact formats and npmViewArgs flags", () => {
    expect(restoreLine("@opum-ai/lore", "0.6.0")).toBe(
      'npm dist-tag add "@opum-ai/lore@0.6.0" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/',
    );
    expect(npmViewArgs("@opum-ai/context", "dist-tags.latest")).toEqual([
      "view",
      "@opum-ai/context",
      "dist-tags.latest",
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ]);
    expect(formatOutput("stage_needed", "true")).toBe("stage_needed=true\n");
    expect(formatOutput("prior_latest_lines", "a\t1.0.0\nb\t0.9.0")).toBe(
      `prior_latest_lines<<${OUTPUT_DELIMITER}\na\t1.0.0\nb\t0.9.0\n${OUTPUT_DELIMITER}\n`,
    );
    expect(() => formatOutput("x", `has ${OUTPUT_DELIMITER} inside\nline`)).toThrow(/delimiter/);
  });
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
