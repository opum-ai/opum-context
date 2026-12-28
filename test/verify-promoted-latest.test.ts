import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { expectedCandidateTarballs } from "../scripts/candidate-receipt.mjs";
import { ALIAS_NAME } from "../scripts/lore-alias-package.mjs";
import type { NpmRunner, PromotedExpectedRow } from "../scripts/verify-promoted-latest.mjs";
import {
  ALIAS_PACKAGE,
  ANONYMOUS,
  expectedPackageRows,
  LAUNCHER_PACKAGE,
  latestReadArgs,
  PUBLIC_REGISTRY,
  parseArgs,
  REGISTRY_PINS,
  readLagAttempts,
  readLatest,
  readServedIntegrity,
  receiptProblems,
  VERIFY_DELAY_MS,
  verifyPromotedLatest,
  versionReadArgs,
} from "../scripts/verify-promoted-latest.mjs";

const SCRIPT = join(import.meta.dir, "..", "scripts", "verify-promoted-latest.mjs");
const MANIFEST = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
  name: string;
  optionalDependencies?: Record<string, string>;
};
const PLATFORMS = Object.keys(MANIFEST.optionalDependencies ?? {});
const VERSION = "1.0.0";
const REPOSITORY = "opum-ai/opum-context";
const SHA = "b".repeat(40);
const RC = "4";
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
// The two CLI tests that reach the stub `npm` on PATH are POSIX-only: the stub is an extensionless
// `#!/usr/bin/env node` file, and on Windows a bare-name `npm` lookup resolves to the runner's
// `npm.exe`/`npm.cmd` (Node also refuses to spawn a `.cmd` without shell:true), so the stub cannot
// shadow it -- the same reason lcli632 and release-promote-phases gate with this shape. The
// production CLI is dispatched only by release-promote.yml's finalize job (ubuntu-latest). The
// pure verifyPromotedLatest tests run on every OS and carry the same GREEN/RED logic; the other
// CLI tests (usage errors, unreadable receipt, exit 3) never reach npm and run on every OS.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

const integrityFor = (index: number) => `sha512-${String.fromCharCode(65 + index).repeat(86)}==`;

function receiptRows(version = VERSION) {
  return expectedPackageRows({ version, platforms: PLATFORMS }).map((row, index) => ({
    ...row,
    integrity: integrityFor(index),
    attestation_id: "att-1",
  }));
}

function makeReceipt(over: Record<string, unknown> = {}) {
  return {
    repository: REPOSITORY,
    workflow: ".github/workflows/release.yml",
    run_id: 654321,
    run_attempt: 1,
    ref: "refs/heads/dev",
    sha: SHA,
    rc: Number(RC),
    tarballs: receiptRows(),
    ...over,
  };
}

const expectedRows = (): PromotedExpectedRow[] =>
  receiptRows().map((row) => ({
    name: row.name,
    version: row.version,
    filename: row.filename,
    integrity: row.integrity,
  }));

function registryRun(
  options: {
    latest?: Record<string, string>;
    views?: Record<string, unknown>;
    failLatest?: Set<string>;
    failViews?: Set<string>;
  } = {},
) {
  const calls: string[] = [];
  const latestMap: Record<string, string> = {};
  const viewMap: Record<string, unknown> = {};
  for (const row of expectedRows()) {
    latestMap[row.name] = VERSION;
    viewMap[`${row.name}@${row.version}`] = {
      name: row.name,
      version: row.version,
      dist: { integrity: row.integrity },
    };
  }
  Object.assign(latestMap, options.latest ?? {});
  Object.assign(viewMap, options.views ?? {});
  const run: NpmRunner = (args) => {
    calls.push(args.join(" "));
    if (args[0] !== "view") return { status: 1, stdout: "", stderr: "stub npm: unsupported command" };
    if (args[2] === "dist-tags.latest") {
      const name = args[1] ?? "";
      if (options.failLatest?.has(name)) return { status: 1, stdout: "", stderr: "npm error code E404" };
      return { status: 0, stdout: `${latestMap[name] ?? ""}\n`, stderr: "" };
    }
    if (args[2] === "--json") {
      const spec = args[1] ?? "";
      const name = spec.lastIndexOf("@") > 0 ? spec.slice(0, spec.lastIndexOf("@")) : spec;
      if (options.failViews?.has(name)) return { status: 1, stdout: "", stderr: "npm error code E404" };
      const view = viewMap[spec];
      if (view === undefined) return { status: 1, stdout: "", stderr: "npm error code E404" };
      return { status: 0, stdout: typeof view === "string" ? view : JSON.stringify(view), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "stub npm: unexpected arguments" };
  };
  return { run, calls };
}

describe("verify-promoted-latest: argv, constants and the expected eight-package set", () => {
  test(`the anonymous registry argv pins --userconfig=${devNull} and both public registry flags`, () => {
    expect(PUBLIC_REGISTRY).toBe("https://registry.npmjs.org/");
    expect(REGISTRY_PINS).toEqual([
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ]);
    expect(ANONYMOUS).toEqual([`--userconfig=${devNull}`, ...REGISTRY_PINS]);
    expect(latestReadArgs("@opum-ai/lore")).toEqual([
      "view",
      "@opum-ai/lore",
      "dist-tags.latest",
      "--prefer-online",
      `--userconfig=${devNull}`,
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ]);
    expect(versionReadArgs("@opum-ai/lore@1.0.0")).toEqual([
      "view",
      "@opum-ai/lore@1.0.0",
      "--json",
      "--prefer-online",
      `--userconfig=${devNull}`,
      "--registry=https://registry.npmjs.org/",
      "--@opum-ai:registry=https://registry.npmjs.org/",
    ]);
  });

  test("readLagAttempts and VERIFY_DELAY_MS mirror promote-latest's bounded window", () => {
    expect(VERIFY_DELAY_MS).toBe(15_000);
    expect(readLagAttempts(0)).toBe(1);
    expect(readLagAttempts(30)).toBe(3);
    expect(readLagAttempts(15, 15_000)).toBe(2);
    expect(readLagAttempts("30", 10_000)).toBe(4);
    expect(readLagAttempts(-1)).toBe(1);
  });

  test("LAUNCHER_PACKAGE/ALIAS_PACKAGE and expectedPackageRows match the candidate receipt contract", () => {
    expect(LAUNCHER_PACKAGE).toBe("@opum-ai/context");
    expect(ALIAS_PACKAGE).toBe(ALIAS_NAME);
    const rows = expectedPackageRows({ version: VERSION, platforms: PLATFORMS });
    expect(rows.map((row) => row.name)).toEqual([...PLATFORMS, LAUNCHER_PACKAGE, ALIAS_PACKAGE]);
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => row.version === VERSION)).toBe(true);
    expect(rows.map((row) => row.filename)).toEqual([
      ...PLATFORMS.map((name) => `${name.replace(/^@/, "").replace("/", "-")}-${VERSION}.tgz`),
      `opum-ai-context-${VERSION}.tgz`,
      `opum-ai-lore-${VERSION}.tgz`,
    ]);
    const candidate = expectedCandidateTarballs({
      version: VERSION,
      platforms: PLATFORMS.map((name) => name.replace("@opum-ai/context-", "")),
    });
    expect(rows.map((row) => row.name).sort()).toEqual(candidate.map((row) => row.name).sort());
    expect(rows.map((row) => row.filename).sort()).toEqual(candidate.map((row) => row.filename).sort());
    expect(() => expectedPackageRows({ version: "1.0", platforms: PLATFORMS })).toThrow(/not an X\.Y\.Z/);
    expect(() => expectedPackageRows({ version: VERSION, platforms: [] })).toThrow(/platforms is empty/);
    expect(() => expectedPackageRows({ version: VERSION, platforms: [PLATFORMS[0]!, PLATFORMS[0]!] })).toThrow(
      /listed twice/,
    );
    expect(() => expectedPackageRows({ version: VERSION, platforms: ["@opum-ai/other"] })).toThrow(/declared/);
  });

  test("parseArgs validates and refuses bad usage", () => {
    expect(
      parseArgs([
        "--receipt",
        "r.json",
        "--version",
        VERSION,
        "--repository",
        REPOSITORY,
        "--expect-sha",
        SHA,
        "--launcher-rc",
        RC,
        "--wait-seconds",
        "30",
      ]),
    ).toEqual({
      receipt: "r.json",
      version: VERSION,
      repository: REPOSITORY,
      expectSha: SHA,
      launcherRc: RC,
      waitSeconds: 30,
    });
    for (const bad of [
      [],
      ["--receipt", "r.json"],
      ["--receipt"],
      ["--version", "1.0"],
      ["--repository", "not-a-slug"],
      ["--expect-sha", "nope"],
      ["--launcher-rc", "0"],
      ["--wait-seconds", "08"],
      ["--unknown"],
      ["--receipt", "a", "--receipt", "b"],
    ]) {
      expect(() => parseArgs(bad)).toThrow();
    }
  });
});

describe("verify-promoted-latest: registry reads fail closed", () => {
  test("readLatest accepts a plain or JSON-quoted string and refuses absent/error/malformed", () => {
    const reply = (result: { status?: number; stdout?: string; stderr?: string }) => () => result;
    expect(readLatest("@opum-ai/context", reply({ status: 0, stdout: "1.0.0\n" }))).toEqual({
      ok: true,
      value: "1.0.0",
    });
    expect(readLatest("@opum-ai/context", reply({ status: 0, stdout: '"1.0.0"\n' }))).toEqual({
      ok: true,
      value: "1.0.0",
    });
    expect(readLatest("@opum-ai/context", reply({ status: 1, stderr: "npm error code E404" })).ok).toBe(false);
    expect(readLatest("@opum-ai/context", reply({ status: 0, stdout: "" })).ok).toBe(false);
    expect(readLatest("@opum-ai/context", reply({ status: 0, stdout: "1.0.0\n2.0.0\n" })).ok).toBe(false);
    expect(readLatest("@opum-ai/context", reply({ status: 0, stdout: '"unterminated' })).ok).toBe(false);
    expect(
      readLatest("@opum-ai/context", () => {
        throw new Error("spawn failed");
      }).ok,
    ).toBe(false);
  });

  test("readServedIntegrity accepts npm 12's one-element array wrapper and refuses malformed answers", () => {
    const integrity = integrityFor(1);
    const reply =
      (stdout: string, status = 0) =>
      () => ({ status, stdout });
    expect(readServedIntegrity("@opum-ai/context", VERSION, reply(JSON.stringify({ dist: { integrity } })))).toEqual({
      ok: true,
      value: integrity,
    });
    expect(readServedIntegrity("@opum-ai/context", VERSION, reply(JSON.stringify([{ dist: { integrity } }])))).toEqual({
      ok: true,
      value: integrity,
    });
    expect(readServedIntegrity("@opum-ai/context", VERSION, reply("not json")).ok).toBe(false);
    expect(readServedIntegrity("@opum-ai/context", VERSION, reply(JSON.stringify({}))).ok).toBe(false);
    expect(
      readServedIntegrity("@opum-ai/context", VERSION, reply(JSON.stringify([{ dist: { integrity } }, { dist: {} }])))
        .ok,
    ).toBe(false);
    expect(readServedIntegrity("@opum-ai/context", VERSION, reply("", 1)).ok).toBe(false);
    expect(
      readServedIntegrity("@opum-ai/context", VERSION, reply(JSON.stringify({ dist: { integrity: "sha256-x" } }))).ok,
    ).toBe(false);
  });
});

describe("verify-promoted-latest: verifyPromotedLatest", () => {
  test("GREEN: all eight packages serve latest == X and the candidate receipt dist.integrity (exact anonymous argv)", async () => {
    const registry = registryRun();
    const result = await verifyPromotedLatest({
      expected: expectedRows(),
      version: VERSION,
      windowSeconds: 0,
      run: registry.run,
    });
    expect(result.ok, result.problems.join("\n")).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.readCount).toBe(16);
    expect(result.rows).toHaveLength(8);
    expect(result.rows.every((row) => row.ok)).toBe(true);
    expect(registry.calls).toHaveLength(16);
    for (const row of expectedRows()) {
      expect(registry.calls).toContain(latestReadArgs(row.name).join(" "));
      expect(registry.calls).toContain(versionReadArgs(`${row.name}@${row.version}`).join(" "));
    }
  });

  test("GREEN: npm 12's one-element array view is accepted", async () => {
    const views: Record<string, unknown> = {};
    for (const row of expectedRows()) {
      views[`${row.name}@${row.version}`] = [
        { name: row.name, version: row.version, dist: { integrity: row.integrity } },
      ];
    }
    const registry = registryRun({ views });
    const result = await verifyPromotedLatest({ expected: expectedRows(), version: VERSION, run: registry.run });
    expect(result.ok, result.problems.join("\n")).toBe(true);
  });

  test("RED: a wrong latest is a failure, retried across the bounded window and still failing closed", async () => {
    const registry = registryRun({ latest: { [ALIAS_PACKAGE]: "0.6.0" } });
    const sleeps: number[] = [];
    const logs: string[] = [];
    const result = await verifyPromotedLatest({
      expected: expectedRows(),
      version: VERSION,
      windowSeconds: 30,
      delayMs: 10_000,
      run: registry.run,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (line) => logs.push(line),
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(4);
    expect(sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(logs).toHaveLength(3);
    expect(registry.calls).toHaveLength(16 * 4);
    expect(result.problems.join("\n")).toContain(`latest reads "0.6.0", expected ${VERSION}`);
    // OCTX-1000: the launcher or alias that is only staged looks like this to finalize.
    expect(result.problems.join("\n")).toContain("until the operator approves it on npmjs.com");
    const row = result.rows.find((entry) => entry.name === ALIAS_PACKAGE);
    expect(row?.ok).toBe(false);
    expect(row?.latest).toBe("0.6.0");
  });

  test("GREEN: a read that succeeds on a later attempt passes after the bounded retry", async () => {
    const failLatest = new Set([ALIAS_PACKAGE]);
    const registry = registryRun({ failLatest });
    const sleeps: number[] = [];
    const result = await verifyPromotedLatest({
      expected: expectedRows(),
      version: VERSION,
      windowSeconds: 30,
      delayMs: 10_000,
      run: registry.run,
      sleep: async (ms) => {
        sleeps.push(ms);
        failLatest.delete(ALIAS_PACKAGE);
      },
    });
    expect(result.ok, result.problems.join("\n")).toBe(true);
    expect(result.attempts).toBe(2);
    expect(sleeps).toEqual([10_000]);
    expect(registry.calls).toHaveLength(32);
  });

  test("RED: a served dist.integrity that differs from the candidate receipt is a failure", async () => {
    const tampered = integrityFor(7);
    const views = {
      [`${LAUNCHER_PACKAGE}@${VERSION}`]: {
        name: LAUNCHER_PACKAGE,
        version: VERSION,
        dist: { integrity: tampered },
      },
    };
    const registry = registryRun({ views });
    const result = await verifyPromotedLatest({ expected: expectedRows(), version: VERSION, run: registry.run });
    expect(result.ok).toBe(false);
    expect(result.problems.join("\n")).toContain("served dist.integrity");
    expect(result.problems.join("\n")).toContain("is not the candidate receipt integrity");
  });

  test("RED: an absent latest or absent version (E404) is a failure, never a pass", async () => {
    const missingLatest = registryRun({ failLatest: new Set([LAUNCHER_PACKAGE]) });
    const a = await verifyPromotedLatest({ expected: expectedRows(), version: VERSION, run: missingLatest.run });
    expect(a.ok).toBe(false);
    expect(a.problems.join("\n")).toContain("exited 1");
    const missingView = registryRun({ failViews: new Set([ALIAS_PACKAGE]) });
    const b = await verifyPromotedLatest({ expected: expectedRows(), version: VERSION, run: missingView.run });
    expect(b.ok).toBe(false);
    expect(b.problems.join("\n")).toContain("exited 1");
  });

  test("RED: malformed or incomplete registry answers fail closed", async () => {
    const cases: Array<[unknown, RegExp]> = [
      ["not json", /not JSON/],
      [JSON.stringify({ name: "@opum-ai/context", version: VERSION }), /no readable dist\.integrity/],
      [JSON.stringify([{ dist: {} }, { dist: {} }]), /not a single object/],
    ];
    for (const [view, expected] of cases) {
      const registry = registryRun({ views: { [`${LAUNCHER_PACKAGE}@${VERSION}`]: view } });
      const result = await verifyPromotedLatest({ expected: expectedRows(), version: VERSION, run: registry.run });
      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(expected);
    }
  });

  test("RED: an empty expected/read set fails closed without touching the registry", async () => {
    const registry = registryRun();
    const result = await verifyPromotedLatest({ expected: [], version: VERSION, run: registry.run });
    expect(result.ok).toBe(false);
    expect(result.readCount).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.problems.join("\n")).toMatch(/zero packages/);
    expect(registry.calls).toEqual([]);
  });

  // OS-independent parity for the two POSIX-only CLI tests (describeOnPosix below): the same
  // GREEN and RED facts, asserted in-process through the injected runner so Windows runs them.
  test("parity with the POSIX-only CLI GREEN/RED cases: eight row outcomes and anonymous reads only", async () => {
    const greenRegistry = registryRun();
    const green = await verifyPromotedLatest({
      expected: expectedRows(),
      version: VERSION,
      windowSeconds: 0,
      run: greenRegistry.run,
    });
    expect(green.ok).toBe(true);
    expect(green.rows).toHaveLength(8);
    expect(green.rows.filter((row) => row.ok)).toHaveLength(8);
    expect(green.readCount).toBe(16);
    expect([...greenRegistry.calls].sort()).toEqual(
      expectedRows()
        .flatMap((row) => [latestReadArgs(row.name).join(" "), versionReadArgs(`${row.name}@${row.version}`).join(" ")])
        .sort(),
    );
    for (const call of greenRegistry.calls) {
      expect(call).toContain(`--prefer-online --userconfig=${devNull} `);
      expect(call).not.toContain("unpublish");
    }

    const redRegistry = registryRun({ latest: { [ALIAS_PACKAGE]: "0.6.0" } });
    const red = await verifyPromotedLatest({
      expected: expectedRows(),
      version: VERSION,
      windowSeconds: 0,
      run: redRegistry.run,
    });
    expect(red.ok).toBe(false);
    expect(red.rows).toHaveLength(8);
    const failed = red.rows.filter((row) => !row.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.name).toBe(ALIAS_PACKAGE);
    expect(failed[0]?.latest).toBe("0.6.0");
    expect(red.problems).toEqual([
      `${ALIAS_PACKAGE}@${VERSION}: latest reads "0.6.0", expected ${VERSION}; a version that is only staged leaves latest unmoved until the operator approves it on npmjs.com`,
    ]);
  });
});

describe("verify-promoted-latest: receiptProblems", () => {
  const baseInput = { version: VERSION, repository: REPOSITORY, expectSha: SHA, launcherRc: RC, platforms: PLATFORMS };

  test("GREEN: the candidate receipt contract validates with exactly eight rows", () => {
    expect(receiptProblems(makeReceipt(), baseInput)).toEqual([]);
  });

  test("RED: malformed receipts and each contract violation are refused", () => {
    const valid = makeReceipt();
    const rows = receiptRows();
    const cases: Array<[string, unknown, RegExp]> = [
      ["not an object", [], /not an object/],
      ["extra top-level key", { ...valid, extra: 1 }, /keys \[.*\] are not exactly/],
      ["wrong repository", { ...valid, repository: "attacker/x" }, /belongs to/],
      ["wrong workflow", { ...valid, workflow: ".github/workflows/ci.yml" }, /workflow/],
      ["bad run_id", { ...valid, run_id: 0 }, /run_id/],
      ["bad run_attempt", { ...valid, run_attempt: 0 }, /run_attempt/],
      ["tag ref", { ...valid, ref: "refs/tags/v1.0.0" }, /named branch ref/],
      ["short sha", { ...valid, sha: "nope" }, /not 40 lowercase hex/],
      ["wrong sha", { ...valid, sha: "c".repeat(40) }, /not the expected candidate sha S/],
      ["wrong rc", { ...valid, rc: 9 }, /not the dispatch launcher_rc/],
      ["missing row", { ...valid, tarballs: rows.slice(0, 7) }, /expected exactly 8/],
      [
        "extra row",
        {
          ...valid,
          tarballs: [
            ...rows.slice(0, 7),
            { ...(rows[7] as object), name: "@opum-ai/other", filename: `other-${VERSION}.tgz` },
          ],
        },
        /unexpected package|does not carry/,
      ],
      ["duplicate row", { ...valid, tarballs: [...rows.slice(0, 7), rows[0]] }, /more than once/],
      [
        "wrong row version",
        { ...valid, tarballs: rows.map((row, index) => (index === 0 ? { ...row, version: "9.9.9" } : row)) },
        /not the candidate version/,
      ],
      [
        "wrong row filename",
        { ...valid, tarballs: rows.map((row, index) => (index === 7 ? { ...row, filename: "wrong.tgz" } : row)) },
        /filename/,
      ],
      [
        "bad integrity",
        { ...valid, tarballs: rows.map((row, index) => (index === 7 ? { ...row, integrity: "sha256-abc" } : row)) },
        /not sha512-<base64>/,
      ],
      [
        "bad attestation_id",
        { ...valid, tarballs: rows.map((row, index) => (index === 7 ? { ...row, attestation_id: "" } : row)) },
        /attestation_id/,
      ],
      [
        "row extra key",
        { ...valid, tarballs: rows.map((row, index) => (index === 0 ? { ...row, extra: 1 } : row)) },
        /keys \[.*\] are not exactly/,
      ],
    ];
    for (const [label, receipt, expected] of cases) {
      const problems = receiptProblems(receipt, baseInput);
      expect(problems.length, label).toBeGreaterThan(0);
      expect(problems.join("\n"), label).toMatch(expected);
    }
    expect(receiptProblems(valid, { ...baseInput, platforms: [] }).join("\n")).toMatch(/could not be derived/);
  });
});

describe("verify-promoted-latest CLI: exit codes, one line per package, and fail-closed receipt checks", () => {
  function makeCliWorkspace(options: { latest?: Record<string, string>; views?: Record<string, unknown> } = {}) {
    const root = mkdtempSync(join(tmpdir(), "verify-promoted-latest-cli-"));
    made.push(root);
    const bin = join(root, "bin");
    mkdirSync(bin);
    const callsPath = join(root, "calls.log");
    writeFileSync(callsPath, "");
    const map: Record<string, { status: number; stdout: string }> = {};
    for (const row of expectedRows()) {
      map[`${row.name}|dist-tags.latest`] = {
        status: 0,
        stdout: options.latest?.[row.name] ?? `${VERSION}\n`,
      };
      map[`${row.name}@${VERSION}|--json`] = {
        status: 0,
        stdout: JSON.stringify(
          options.views?.[row.name] ?? { name: row.name, version: row.version, dist: { integrity: row.integrity } },
        ),
      };
    }
    const registryPath = join(root, "registry.json");
    writeFileSync(registryPath, JSON.stringify(map));
    const stub = [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      `const calls = ${JSON.stringify(callsPath)};`,
      `const map = JSON.parse(fs.readFileSync(${JSON.stringify(registryPath)}, "utf8"));`,
      "const args = process.argv.slice(2);",
      'fs.appendFileSync(calls, args.join(" ") + "\\n");',
      'if (args[0] !== "view") { process.stderr.write("unexpected npm command\\n"); process.exit(1); }',
      "const entry = map[`${args[1]}|${args[2]}`];",
      'if (!entry) { process.stderr.write("npm error code E404\\n"); process.exit(1); }',
      "process.stdout.write(entry.stdout);",
      "process.exit(entry.status);",
    ].join("\n");
    writeFileSync(join(bin, "npm"), stub);
    chmodSync(join(bin, "npm"), 0o755);
    return {
      bin,
      calls() {
        return readFileSync(callsPath, "utf8");
      },
      writeReceipt(name: string, value: unknown) {
        const path = join(root, name);
        writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
        return path;
      },
    };
  }
  const envWith = (bin: string, extra: Record<string, string> = {}) => ({
    ...extra,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    VERIFY_PROMOTED_LATEST_SELFTEST_THROW: extra.VERIFY_PROMOTED_LATEST_SELFTEST_THROW ?? "",
  });
  const cli = (args: string[], env: Record<string, string>) => {
    const result = Bun.spawnSync({
      cmd: ["node", SCRIPT, ...args],
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      out: result.stdout.toString() + result.stderr.toString(),
    };
  };
  const validArgs = (receiptPath: string) => [
    "--receipt",
    receiptPath,
    "--version",
    VERSION,
    "--repository",
    REPOSITORY,
    "--expect-sha",
    SHA,
    "--launcher-rc",
    RC,
    "--wait-seconds",
    "0",
  ];

  describeOnPosix("with a stub npm on PATH (POSIX only; see describeOnPosix above)", () => {
    test("GREEN: exit 0, one ok line per package (eight), sixteen anonymous reads", () => {
      const ws = makeCliWorkspace();
      const receiptPath = ws.writeReceipt("candidate-receipt.json", makeReceipt());
      const r = cli(validArgs(receiptPath), envWith(ws.bin));
      expect(r.code, r.out).toBe(0);
      expect(r.stdout.match(/^ok {3}/gm) ?? []).toHaveLength(8);
      expect(r.stdout).toContain(`verify-promoted-latest: all 8 package(s) at ${VERSION}`);
      expect(ws.calls().trim().split("\n")).toHaveLength(16);
      for (const row of expectedRows()) {
        expect(ws.calls()).toContain(`view ${row.name} dist-tags.latest `);
        expect(ws.calls()).toContain(`view ${row.name}@${VERSION} --json `);
      }
      expect(ws.calls()).not.toContain("unpublish");
    });

    test("RED: exit 1 with one FAIL line for the package and an error summary", () => {
      const ws = makeCliWorkspace({ latest: { [ALIAS_PACKAGE]: "0.6.0\n" } });
      const receiptPath = ws.writeReceipt("candidate-receipt.json", makeReceipt());
      const r = cli(validArgs(receiptPath), envWith(ws.bin));
      expect(r.code).toBe(1);
      expect(r.stdout.match(/^(ok|FAIL)/gm) ?? []).toHaveLength(8);
      expect(r.stdout).toContain(`FAIL ${ALIAS_PACKAGE}@${VERSION} latest="0.6.0"`);
      expect(r.stderr).toContain("verify-promoted-latest refused");
    });
  });

  test("usage errors exit 2 before any registry read", () => {
    const ws = makeCliWorkspace();
    for (const [args, expected] of [
      [[], /required/],
      [
        [
          "--receipt",
          "x.json",
          "--version",
          "1.0",
          "--repository",
          REPOSITORY,
          "--expect-sha",
          SHA,
          "--launcher-rc",
          RC,
        ],
        /--version must be an X\.Y\.Z/,
      ],
      [
        [
          "--receipt",
          "x.json",
          "--version",
          VERSION,
          "--repository",
          REPOSITORY,
          "--expect-sha",
          "nope",
          "--launcher-rc",
          RC,
        ],
        /--expect-sha must be/,
      ],
      [
        [
          "--receipt",
          "x.json",
          "--version",
          VERSION,
          "--repository",
          REPOSITORY,
          "--expect-sha",
          SHA,
          "--launcher-rc",
          "0",
        ],
        /--launcher-rc must be/,
      ],
      [[...validArgs("x.json"), "--wait-seconds", "08"], /--wait-seconds/],
      [[...validArgs("x.json"), "--unknown"], /unknown argument/],
    ] as Array<[string[], RegExp]>) {
      const r = cli(args, envWith(ws.bin));
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toMatch(expected);
    }
    expect(ws.calls()).toBe("");
  });

  test("an unreadable or invalid receipt exits 1 before any registry read", () => {
    const ws = makeCliWorkspace();
    const missing = cli(validArgs(join(ws.bin, "missing.json")), envWith(ws.bin));
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("could not read the candidate receipt");
    const badJson = ws.writeReceipt("bad.json", "{not json");
    const bad = cli(validArgs(badJson), envWith(ws.bin));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("could not read the candidate receipt");
    const wrongSha = ws.writeReceipt("wrong.json", { ...makeReceipt(), sha: "c".repeat(40) });
    const invalid = cli(validArgs(wrongSha), envWith(ws.bin));
    expect(invalid.code).toBe(1);
    expect(invalid.out).toContain("not the expected candidate sha S");
    expect(ws.calls()).toBe("");
  });

  test("a defect in the script exits 3 and says so", () => {
    const ws = makeCliWorkspace();
    const receiptPath = ws.writeReceipt("candidate-receipt.json", makeReceipt());
    const r = cli(validArgs(receiptPath), envWith(ws.bin, { VERIFY_PROMOTED_LATEST_SELFTEST_THROW: "1" }));
    expect(r.code).toBe(3);
    expect(r.out).toContain("CRASHED");
  });
});
