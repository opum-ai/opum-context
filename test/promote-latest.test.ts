/**
 * promote-latest.test.ts — the `latest` move (LCLI-613, constitution Article 3 clause 5), and since
 * LCLI-621 the root launcher's fresh publish of X onto `latest` (Article 3 clause 5 as amended by
 * ODOC-302; the paired design with quest-cli QCLI-399; opum-cli-e2e receipts/README.md steps 5-7).
 *
 * scripts/promote-latest.mjs is driven end to end through its one injectable runner against an
 * in-memory GitHub and registry, so every npm and gh call it makes is observed and none reaches a
 * network. The world serves the Release run, its npm-packages artifact (eight tarballs, the two
 * launchers built here as real gzipped ustar archives so scripts/launcher-equivalence.mjs runs on
 * them for real), the pass-1 receipt, the pair receipt, the tag peel and the registry.
 *
 * Proven here: every pre-move refusal (tag, run, artifact, pass-1 receipt, staging, pair receipt,
 * quest first, step 6, X already on npm as other bytes) exits 1 with no record and no write; the
 * clean case promotes -- record first, six platforms by dist-tag, then exactly one
 * `npm publish <X> --tag latest`, last; step 6 re-runs after the platform move and a change there
 * rolls every moved tag back, the launcher's included; a resume moves the tag instead of
 * republishing; step 7 verifies all seven tags and npm's X integrity; the README read-back runs
 * scripts/readme-readback.sh once, after step 7, against the X tarball's own package.json and
 * README.md, and a read-back that does not pass exits 3 with no rollback and no further write
 * (LCLI-616); --rollback restores all seven by dist-tag and unpublishes nothing.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { changelogAtRefArgs } from "../scripts/github-release.mjs";
import { ALIAS_NAME } from "../scripts/lore-alias-package.mjs";
import {
  expectedTarballNames,
  PAIR_RECEIPT_KIND,
  PLATFORMS,
  RELEASE_PACKAGES,
  tarballName,
} from "../scripts/pair-receipt.mjs";
import {
  artifactDownloadArgs,
  checkReleaseRun,
  checkRollbackState,
  checkServedLauncher,
  commitReadArgs,
  distTagAddArgs,
  distTagReadArgs,
  downloadServedTarball,
  errorAnnotations,
  evaluateWindowsProbeExcuse,
  jobLogReadArgs,
  launcherPublishArgs,
  main,
  POST_LATEST_RUNBOOK_ITEM,
  type PromotionRecord,
  postLatestChecklist,
  publishFinalLauncher,
  questPublishTimesReadArgs,
  READBACK_FAILED,
  READBACK_NOT_CONFIRMED,
  READBACK_PASSED,
  README_READBACK_EXIT,
  README_READBACK_SCRIPT,
  RECORD_KIND,
  REGISTRY_WINDOW,
  RELEASE_VERSION,
  readbackEnv,
  readbackRereadCommands,
  readLagAttempts,
  releaseRunJobsReadArgs,
  releaseRunReadArgs,
  resolveSkillsTree,
  rollback,
  runReadmeReadback,
  SEMVER,
  tokenShape,
  treeReadArgs,
  validateRecord,
  verifyFinalLauncher,
  versionReadArgs,
  withoutAliasSplitSummary,
} from "../scripts/promote-latest.mjs";

const V = "5.6.7";
const RC = "5.6.7-rc.2";
const PRIOR = "5.6.6";
const RUN = "4242";
const COMMIT = "a".repeat(40);
const TAG_OBJECT = "9".repeat(40);
const GIT = "git";
const LAUNCHER = "@opum-ai/context";
const RC_FILE = `opum-ai-context-${RC}.tgz`;
const X_FILE = `opum-ai-context-${V}.tgz`;
const integrity = (name: string) => `sha512-${Buffer.from(name).toString("base64")}==`;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sri = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const FAST = { attempts: 1, delayMs: 0, sleep: async () => {} };
/** The root tree of COMMIT and its skills/ entry, as the world's gh api serves them (LCLI-616 review F4). */
const ROOT_TREE = "b".repeat(40);
const SKILLS_TREE = "c".repeat(40);
/** The README.md inside the X launcher tarball, as launcher() below writes it. */
const X_README = `# lore\n\n> **Status: ${V} released.** Tag \`v${V}\`\n`;
const REGISTRY = "https://registry.npmjs.org/";
/** Both flags every npm call must carry (review F6): `--registry` alone loses to an `@opum-ai:registry` in any npmrc. */
const PINS = [`--registry=${REGISTRY}`, `--@opum-ai:registry=${REGISTRY}`];
const PINS_TEXT = PINS.join(" ");
const PLATFORM_PACKAGES = RELEASE_PACKAGES.filter((name) => name !== LAUNCHER);
// The real read-back script is bash with mktemp and cmp; it runs on the release operator's Mac.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

// ── Launcher tarballs: a minimal ustar writer (as test/launcher-equivalence.test.ts), so the bytes
// are exactly what each case says on every platform and the real equivalence gate reads them.
function tarball(entries: Array<{ path: string; content: string; mode?: number }>, level?: number): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512);
    const put = (text: string, offset: number, length: number) => header.write(text, offset, length, "utf8");
    const num = (n: number, offset: number, length: number) =>
      put(`${n.toString(8).padStart(length - 1, "0")}\0`, offset, length);
    put(entry.path, 0, 100);
    num(entry.mode ?? 0o644, 100, 8);
    num(0, 108, 8);
    num(0, 116, 8);
    num(content.length, 124, 12);
    num(499162500, 136, 12);
    header.fill(32, 148, 156);
    put("0", 156, 1);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]), level === undefined ? {} : { level });
}

/** `level` repacks the SAME entries at another gzip level: other bytes, an equivalent launcher. */
function launcher(version: string, readmeExtra = "", level?: number): Buffer {
  const manifest = `${JSON.stringify(
    {
      name: LAUNCHER,
      version,
      optionalDependencies: Object.fromEntries(PLATFORMS.map((p) => [`@opum-ai/context-${p}`, V])),
      bin: { lore: "bin/opum-context.cjs" },
    },
    null,
    2,
  )}\n`;
  return tarball(
    [
      { path: "package/LICENSE", content: "MIT\n" },
      { path: "package/bin/opum-context.cjs", content: "#!/usr/bin/env node\n", mode: 0o755 },
      { path: "package/package.json", content: manifest },
      {
        path: "package/README.md",
        content: `# lore\n\n> **Status: ${version} released.** Tag \`v${version}\`\n${readmeExtra}`,
      },
    ],
    level,
  );
}

/** The Release run's npm-packages artifact: eight tarballs. */
function artifact(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const p of PLATFORMS) files.set(`opum-ai-context-${p}-${V}.tgz`, Buffer.from(`platform ${p} ${V}\n`));
  files.set(RC_FILE, launcher(RC));
  files.set(X_FILE, launcher(V));
  return files;
}

// ── The REAL read-back's output (LCLI-616 review F1) ─────────────────────────────────────────────
// Promote classifies a read-back by the script's verdict line, and an earlier revision took "the
// last line" instead and passed its tests only because a hand-written stub happened to end on the
// right line. So every read-back outcome the world serves here is the REAL scripts/readme-readback.sh
// run once against the X launcher's own package.json and README.md with a stub `npm` on PATH, and
// its real stdout, stderr and exit code are what promote receives.
type ReadbackKind = "pass" | "empty-listed" | "empty-unlisted" | "mismatch";
type ReadbackOutput = { code: number; stdout: string; stderr: string };
const realReadbacks = new Map<ReadbackKind, ReadbackOutput>();
/**
 * On win32 the script is not run (it is POSIX-only; see describeOnPosix). Promote's handling of
 * each verdict is platform-independent, so each kind gets a stand-in with the SAME exit code and
 * verdict class the real script produces for it; the verdict wording itself is asserted only on
 * POSIX, where the real script runs. An earlier revision served PASSED for every kind, so the
 * DID NOT PASS and NOT CONFIRMED tests received exit 0 on windows-latest (LCLI-616, #342).
 */
const WIN32_STAND_IN: Record<ReadbackKind, ReadbackOutput> = {
  pass: { code: 0, stdout: "A4 VERDICT: PASSED (win32 stand-in: the real script is POSIX-only)\n", stderr: "" },
  "empty-listed": { code: 1, stdout: "A4 VERDICT: FAILED (win32 stand-in: empty, packument lists X)\n", stderr: "" },
  "empty-unlisted": {
    code: 0,
    stdout: "A4 VERDICT: NOT-CONFIRMED (win32 stand-in: empty, X not in the packument yet)\n",
    stderr: "",
  },
  mismatch: { code: 1, stdout: "A4 VERDICT: FAILED (win32 stand-in: a page matching no release)\n", stderr: "" },
};
function realReadback(kind: ReadbackKind): ReadbackOutput {
  const cached = realReadbacks.get(kind);
  if (cached) return cached;
  if (process.platform === "win32") return WIN32_STAND_IN[kind];
  const dir = mkdtempSync(resolve(tmpdir(), "lore-real-readback-"));
  const bin = join(dir, "bin");
  const cwd = join(dir, "x");
  for (const d of [bin, cwd]) mkdirSync(d, { recursive: true });
  const x = launcher(V);
  const manifest = JSON.parse(
    // The launcher's own manifest, not a restatement of it.
    String(spawnSync("tar", ["-xzO", "-f", "-", "package/package.json"], { input: x }).stdout),
  );
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(cwd, "README.md"), X_README);
  const served = {
    pass: { readme: X_README.trimEnd(), versions: [PRIOR, V] },
    "empty-listed": { readme: "", versions: [PRIOR, V] },
    "empty-unlisted": { readme: "", versions: [PRIOR] },
    mismatch: { readme: "# lore, but not the README this release packed", versions: [PRIOR, V] },
  }[kind];
  writeFileSync(join(dir, "readme.txt"), served.readme);
  writeFileSync(join(dir, "versions.json"), JSON.stringify(served.versions));
  writeFileSync(join(dir, "packument.json"), JSON.stringify([{ readme: served.readme, versions: served.versions }]));
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/usr/bin/env bash",
      `case " $* " in *" readme versions "*) cat "${join(dir, "packument.json")}"; exit 0 ;; esac`,
      `for a in "$@"; do [ "$a" = versions ] && { cat "${join(dir, "versions.json")}"; exit 0; }; done`,
      `printf '%s' "$(cat "${join(dir, "readme.txt")}")"`,
    ].join("\n"),
    { mode: 0o755 },
  );
  const r = spawnSync("bash", [README_READBACK_SCRIPT], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, REGISTRY_WINDOW_SECONDS: "0" },
  });
  rmSync(dir, { recursive: true, force: true });
  const output = { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  realReadbacks.set(kind, output);
  return output;
}

function goodPass1(files: Map<string, Buffer>, commit = COMMIT): Record<string, unknown> {
  // An artifact case may have removed a file; the receipt still names what the release should carry.
  const digest = (name: string) => sha256(files.get(name) ?? Buffer.alloc(0));
  return {
    schemaVersion: 1,
    kind: "opum.qualification-receipt.v1",
    product: "lore",
    version: V,
    commit,
    releaseRunId: Number(RUN),
    tarballs: Object.fromEntries(expectedTarballNames(V, RC).map((name) => [name, digest(name)])),
    launcherVersion: RC,
    launcherSubstitution: {
      verdict: "MATCH",
      finalTarball: { filename: X_FILE, sha256: digest(X_FILE) },
      method: "entry by entry, X-rc.N -> X",
      mismatches: [],
    },
    verdict: "QUALIFIED",
  };
}

function goodReceipt(commit = COMMIT): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: PAIR_RECEIPT_KIND,
    pair: {
      lore: {
        version: V,
        commit,
        launcherVersion: RC,
        tarballs: Object.fromEntries(
          expectedTarballNames(V, RC).map((n) => [n, { sha256: "c".repeat(64), distIntegrity: integrity(n) }]),
        ),
      },
      quest: { version: V, commit: "b".repeat(40), launcherVersion: RC, tarballs: {} },
    },
    installedFrom: { lore: { source: "registry" }, quest: { source: "registry" } },
    verdict: "QUALIFIED",
  };
}

// ── DEC-204 (a4): the shape of the 0.14.1 dry run (Release run 39366418979) ──────────────────────
// The REAL job list of that run, minus the provenance-post job DEC-331 deleted, ids and names as `gh api .../runs/39366418979/jobs` returned them:
// 2 Windows probe arms failed at setup-quest's Windows refusal, 4 jobs skipped by construction (the
// 1 GiB observation, this release's own provenance verification, the candidate-mode-only candidate
// receipt job, publish) and 20 succeeded; quest 0.14.1
// had no publish time (the launcher at X is published only at latest). Each Windows arm's log is the
// real one's shape: a BOM, timestamps, ANSI-coloured step source, then exactly two ##[error] lines.
const RUN_STARTED = "2026-10-20T03:50:49Z";
const WIN_X64_ID = 118445199876;
const WIN_ARM64_ID = 118445199864;
const LINUX_X64_PROBE_ID = 118445199922;
const PACKAGE_JOB_ID = 118445326681;
const PUBLISH_JOB_ID = 118446045540;
const LADYBUG_OBSERVATION_ID = 118444260849;
const CANDIDATE_RECEIPT_ID = 118446100001;
const probeJobName = (platform: string) =>
  `release gate probe (${platform}: fresh build accepts [targets], previous release rejects it)`;
type JobFixture = { id: number; name: string; conclusion: string | null };
const REAL_JOBS: JobFixture[] = [
  [118444201213, "success", "lore/quest version parity (constitution Article 3 clause 6)"],
  [118444201370, "success", "resolve the release platform matrix"],
  [118444201436, "success", "re-verify published provenance still resolves (LCLI-481)"],
  [118444201468, "success", "breaking CHANGELOG entry vs the bump (lore and quest, QCLI-328)"],
  [118444201508, "success", "window variables are whole seconds (LCLI-634)"],
  [118444225345, "success", "assert release package versions + metadata are consistent"],
  [118444259936, "success", "Ladybug concurrency and crash qualification (ubuntu-24.04 x64)"],
  [118444260056, "success", "Ladybug bounded 100 MiB qualification (ubuntu-24.04 x64)"],
  [LADYBUG_OBSERVATION_ID, "skipped", "Ladybug optional 1 GiB observation (ubuntu-24.04 x64)"],
  ...["darwin-x64", "win32-x64", "win32-arm64", "linux-arm64", "linux-x64", "darwin-arm64"].map(
    (platform, i): [number, string, string] => [
      118444700818 + i,
      "success",
      `matching-host package qualification (${platform})`,
    ],
  ),
  [118445199817, "success", "Assemble Ladybug acceptance evidence"],
  [WIN_ARM64_ID, "failure", probeJobName("win32-arm64")],
  [118445199866, "success", probeJobName("darwin-arm64")],
  [WIN_X64_ID, "failure", probeJobName("win32-x64")],
  [LINUX_X64_PROBE_ID, "success", probeJobName("linux-x64")],
  [118445199936, "success", probeJobName("darwin-x64")],
  [118445200098, "success", probeJobName("linux-arm64")],
  [PACKAGE_JOB_ID, "success", "package + install-sanity (dry-run, never publishes)"],
  // OCTX-883: candidate-mode-only, so skipped on every release run.
  [CANDIDATE_RECEIPT_ID, "skipped", "candidate receipt (pack only)"],
  [PUBLISH_JOB_ID, "skipped", "publish (npm stage, DEC-331)"],
].map(([id, conclusion, name]) => ({ id: id as number, conclusion: conclusion as string, name: name as string }));
function dryRunJobs(patch: (jobs: JobFixture[]) => JobFixture[] = (jobs) => jobs) {
  const jobs = patch(REAL_JOBS.map((job) => ({ ...job })));
  return { total_count: jobs.length, jobs };
}
const WINDOWS_REFUSAL_LINE =
  "##[error]setup-quest's source fallback does not support Windows runners (this runner is Windows): its shim is an extensionless bash script, which a bare-name lookup cannot resolve there. A Windows caller needs a different mechanism — see ADR-0023 and DEC-55.";
/** A Windows arm's log: BOM, timestamps, the step's own coloured SOURCE echoing the words (as the real log does), then the annotations. */
function windowsLog(annotations: string[] = [WINDOWS_REFUSAL_LINE, "##[error]Process completed with exit code 1."]) {
  return [
    "﻿2026-10-20T03:54:35.9711912Z Current runner version: '2.337.0'",
    "2026-10-20T03:55:07.1000000Z ##[group]Run ./.github/actions/setup-quest",
    `2026-10-20T03:55:07.2000000Z \u001b[36;1m  echo "::error::setup-quest's source fallback does not support Windows runners (this runner is $RUNNER_OS)"\u001b[0m`,
    ...annotations.map((line, i) => `2026-10-20T03:55:08.${i}915292Z ${line}`),
    "2026-10-20T03:55:08.2000000Z Cleaning up orphan processes",
  ].join("\n");
}
const DRY_RUN_LOGS = { [WIN_X64_ID]: windowsLog(), [WIN_ARM64_ID]: windowsLog() };
/** The world a run of that shape lives in. */
const excusedWorld = (options: WorldOptions = {}): WorldOptions => ({
  run: { conclusion: "failure", created_at: RUN_STARTED },
  jobLogs: DRY_RUN_LOGS,
  ...options,
});

type WorldOptions = {
  receipt?: unknown;
  pass1?: unknown | ((files: Map<string, Buffer>) => unknown);
  tags?: Record<string, Record<string, string>>;
  tagCommit?: string | null;
  run?: Record<string, unknown>;
  /** Edits the eight artifact files before the download serves them. */
  artifact?: (files: Map<string, Buffer>) => void;
  downloadFails?: boolean;
  /** What `npm pack @opum-ai/context@<RC>` serves; default the artifact's rc. "fail" throws. */
  servedRc?: Buffer | "fail";
  /** @opum-ai/context@V already on npm as these bytes (a resume), or unreadable. */
  xPublished?: Buffer | "unreadable";
  /** npm serves this integrity for X after the publish (step 7's mismatch). */
  publishedIntegrity?: string;
  failAdd?: string;
  failAfterApply?: string;
  failRestore?: string;
  failPublish?: boolean;
  failPublishAfterApply?: boolean;
  questLatest?: string | null;
  /**
   * How `bash scripts/readme-readback.sh` answers: the REAL script's output for that outcome
   * (default "pass"), delivered as execFile delivers it -- resolved on exit 0, else an Error carrying
   * the exit code, stdout and stderr -- or "spawn" for a script that could not start at all.
   */
  readback?: ReadbackKind | "spawn";
  /** How gh answers the skills/ tree reads: "fail" throws, "missing" serves a root tree without it. */
  skills?: "fail" | "missing";
  onAdd?: () => void;
  /** LCLI-689: this many dist-tags reads of the launcher AFTER its publish still serve the prior latest (npm read lag). */
  lagReads?: number;
  /** LCLI-689: this many probeVersion reads of the launcher AFTER its publish answer not-found (npm read lag). */
  lagProbes?: number;
  /** LCLI-748: every dist-tags read of the launcher serves this latest, whatever was written (a restore that never reads back). */
  staleLauncherLatest?: string;
  /** LCLI-748: platform dist-tags reads past this many fail (E503): the staging read passes, a later read fails. */
  failPlatformTagReadsAfter?: number;
  /** Runs once, when the LAST platform's latest move to V lands. */
  afterPlatforms?: (w: World) => void;
  /**
   * How `gh release view v<V>` answers (LCLI-622): absent by default ("release not found"), "fail"
   * for a gh that cannot read the repository, or the JSON of an existing release (a string is
   * served verbatim, for unparseable or non-object output).
   */
  release?: string | { tagName?: string; body?: unknown; isDraft?: unknown; isPrerelease?: unknown };
  /** `gh release create` / `gh release edit` fail with this stderr. */
  failReleaseWrite?: string;
  /**
   * LCLI-639: what the raw-contents read of CHANGELOG.md AT the peeled commit answers. Default
   * CHANGELOG_FIXTURE; "fail" throws, as a gh that cannot read it does. The promotion has no other
   * source for its notes, so changing this is the only way to change them.
   */
  changelog?: string | "fail";
  /** DEC-204 (a4): the jobs document `gh api .../runs/<RUN>/jobs` answers; "fail" throws. Default the 0.14.1 dry run's shape. */
  jobs?: unknown;
  /** DEC-204 (a4): job id -> the log `gh api .../jobs/<id>/logs` answers; an id with no entry throws. */
  jobLogs?: Record<number, string>;
  /** DEC-204 (a4): quest's `time` map from `npm view @opum-ai/quest time`; "fail" throws. Default carries no entry for V. */
  questTimes?: Record<string, string> | "fail";
};

type World = ReturnType<typeof world>;

/**
 * An in-memory GitHub + registry behind one runner. `calls` records every argv; `writes` records
 * every registry write, dist-tag moves and publishes alike, in order.
 */
function world(options: WorldOptions = {}) {
  const tags: Record<string, Record<string, string>> = {};
  for (const name of RELEASE_PACKAGES)
    tags[name] = {
      latest: PRIOR,
      "release-candidate": name === LAUNCHER ? RC : V,
      ...(options.tags?.[name] ?? {}),
    };
  const calls: string[][] = [];
  let lagged = 0;
  let laggedProbes = 0;
  let platformTagReads = 0;
  const writes: string[] = [];
  /**
   * EVERY npm call, read or write, must carry both registry pins (review F6); one that does not is
   * recorded here. Writes are recorded without the pins, so the expectations below stay readable.
   */
  const unpinned: string[] = [];
  const write = (args: string[]) => {
    writes.push(args.filter((a) => !PINS.includes(a)).join(" "));
  };
  const envs: Array<Record<string, string | undefined>> = [];
  /** Every read-back run: where, under what environment, and the two files its cwd held THEN. */
  const readbacks: Array<{
    args: string[];
    cwd: string;
    env: Record<string, string | undefined>;
    packageJson: string;
    readme: string;
  }> = [];
  const files = artifact();
  options.artifact?.(files);
  const commit = "tagCommit" in options ? options.tagCommit : COMMIT;
  const receipt = "receipt" in options ? options.receipt : goodReceipt(commit ?? COMMIT);
  const pass1 =
    "pass1" in options
      ? typeof options.pass1 === "function"
        ? (options.pass1 as (f: Map<string, Buffer>) => unknown)(files)
        : options.pass1
      : goodPass1(files, commit ?? COMMIT);
  const state: {
    servedRc: Buffer | "fail";
    xPublished: Buffer | "unreadable" | null;
    downloadDir: string | null;
    platformsMoved: number;
    /** LCLI-622: the notes file's bytes, read while `gh release create` ran. */
    releaseNotes: string | null;
    /** LCLI-622: whether any private npmrc a write used still existed when a gh release write ran. */
    npmrcAtReleaseWrite: boolean | null;
  } = {
    servedRc: options.servedRc ?? (files.get(RC_FILE) as Buffer),
    xPublished: options.xPublished ?? null,
    downloadDir: null,
    platformsMoved: 0,
    releaseNotes: null,
    npmrcAtReleaseWrite: null,
  };
  const self = {
    run: async (command: string, args: string[], opts: Record<string, unknown> = {}) => {
      calls.push([command, ...args]);
      const line = [command, ...args].join(" ");
      if (command === "npm" && !PINS.every((pin) => args.includes(pin))) unpinned.push(line);
      if (command === "security") throw Object.assign(new Error("no keychain item"), { code: 44 });
      const receiptAt = (path: string) =>
        `gh api --hostname github.com -H Accept: application/vnd.github.raw repos/opum-ai/opum-e2e/contents/${path}?ref=main`;
      const serve = (doc: unknown) => {
        if (doc === undefined) throw Object.assign(new Error("Command failed"), { stderr: "gh: Not Found (HTTP 404)" });
        return { stdout: typeof doc === "string" ? doc : JSON.stringify(doc) };
      };
      if (command === "gh" && line === receiptAt(`receipts/pair/${V}.json`)) return serve(receipt);
      if (command === "gh" && line === receiptAt(`receipts/lore/${V}.json`)) return serve(pass1);
      // lore's release tags are ANNOTATED: the ref names a tag object, which names the commit.
      if (
        command === "gh" &&
        line === `gh api --hostname github.com repos/opum-ai/opum-context/${GIT}/ref/tags/v${V}`
      ) {
        if (commit === null) throw Object.assign(new Error("Command failed"), { stderr: "gh: Not Found (HTTP 404)" });
        return { stdout: JSON.stringify({ ref: `refs/tags/v${V}`, object: { type: "tag", sha: TAG_OBJECT } }) };
      }
      if (
        command === "gh" &&
        line === `gh api --hostname github.com repos/opum-ai/opum-context/${GIT}/tags/${TAG_OBJECT}`
      )
        return { stdout: JSON.stringify({ sha: TAG_OBJECT, object: { type: "commit", sha: commit } }) };
      // LCLI-639: the release notes are CHANGELOG.md's bytes AT the commit v<V> peels to, read with
      // this one call. The argv comes from the module's own exported builder, so a test cannot pin
      // a shape the script does not send -- and a read at any OTHER ref matches nothing and throws.
      if (command === "gh" && line === `gh ${changelogAtRefArgs(commit ?? COMMIT).join(" ")}`) {
        if (options.changelog === "fail")
          throw Object.assign(new Error("Command failed: gh api"), { stderr: "HTTP 502: Bad gateway\n" });
        return { stdout: options.changelog ?? CHANGELOG_FIXTURE };
      }
      if (command === "gh" && line === `gh ${releaseRunReadArgs(RUN).join(" ")}`)
        return {
          stdout: JSON.stringify({
            id: Number(RUN),
            path: ".github/workflows/release.yml",
            head_sha: commit,
            conclusion: "success",
            event: "workflow_dispatch",
            head_repository: { full_name: "opum-ai/opum-context" },
            ...(options.run ?? {}),
          }),
        };
      // DEC-204 (a4): the run's jobs, one job's log, and quest's publish times. Argvs come from the
      // module's own builders, so a test cannot pin a shape the script does not send.
      if (command === "gh" && line === `gh ${releaseRunJobsReadArgs(RUN).join(" ")}`) {
        if (options.jobs === "fail") throw Object.assign(new Error("Command failed"), { stderr: "HTTP 502" });
        return { stdout: JSON.stringify(options.jobs ?? dryRunJobs()) };
      }
      if (command === "gh" && args[0] === "api" && args.some((a) => a.includes("/actions/jobs/"))) {
        const id = Number(/\/jobs\/(\d+)\/logs$/.exec(args[args.length - 1] ?? "")?.[1]);
        expect(args).toEqual(jobLogReadArgs(id));
        const log = options.jobLogs?.[id];
        if (log === undefined) throw Object.assign(new Error("Command failed"), { stderr: "HTTP 404" });
        return { stdout: log };
      }
      if (command === "npm" && args[0] === "view" && args[1] === "@opum-ai/quest" && args[2] === "time") {
        expect(args).toEqual(questPublishTimesReadArgs());
        if (options.questTimes === "fail") throw new Error("E503 registry unreachable");
        return { stdout: JSON.stringify([{ created: "2026-01-01T00:00:00.000Z", ...(options.questTimes ?? {}) }]) };
      }
      if (command === "gh" && args[0] === "run" && args[1] === "download") {
        const dir = args[args.length - 1] as string;
        expect(args).toEqual(artifactDownloadArgs(RUN, dir));
        if (options.downloadFails) throw Object.assign(new Error("Command failed"), { stderr: "no artifact matches" });
        state.downloadDir = dir;
        for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes);
        return { stdout: "" };
      }
      if (command === "npm" && args[0] === "view" && args[1] === "@opum-ai/quest" && args[2] === "dist-tags") {
        const questLatest = "questLatest" in options ? options.questLatest : V;
        if (questLatest === null) throw new Error("E503 registry unreachable");
        return { stdout: JSON.stringify([{ latest: questLatest, "release-candidate": V }]) };
      }
      if (command === "npm" && args[0] === "view" && args[2] === "dist-tags") {
        if (
          options.failPlatformTagReadsAfter !== undefined &&
          args[1] !== LAUNCHER &&
          ++platformTagReads > options.failPlatformTagReadsAfter
        )
          throw new Error("E503 registry unreachable");
        const t = tags[args[1] as string];
        if (!t) throw new Error("E404");
        if (args[1] === LAUNCHER && options.staleLauncherLatest)
          return { stdout: JSON.stringify([{ ...t, latest: options.staleLauncherLatest }]) };
        if (args[1] === LAUNCHER && state.xPublished && lagged < (options.lagReads ?? 0)) {
          lagged++;
          return { stdout: JSON.stringify([{ ...t, latest: PRIOR }]) };
        }
        return { stdout: JSON.stringify([t]) };
      }
      if (command === "bash" && args[0] === README_READBACK_SCRIPT) {
        const cwd = String(opts.cwd);
        readbacks.push({
          args,
          cwd,
          env: (opts.env ?? {}) as Record<string, string | undefined>,
          packageJson: readFileSync(join(cwd, "package.json"), "utf8"),
          readme: readFileSync(join(cwd, "README.md"), "utf8"),
        });
        if (options.readback === "spawn")
          throw Object.assign(new Error("spawn bash ENOENT"), { code: "ENOENT", stdout: "", stderr: "" });
        const real = realReadback(options.readback ?? "pass");
        if (real.code !== 0) throw Object.assign(new Error(`Command failed: bash ${README_READBACK_SCRIPT}`), real);
        return { stdout: real.stdout, stderr: real.stderr };
      }
      // LCLI-622: the GitHub Release, host and repository pinned on every call.
      if (command === "gh" && args[0] === "release") {
        expect(args.slice(2, 5)).toEqual([`v${V}`, "-R", "github.com/opum-ai/opum-context"]);
        if (args[1] === "view") {
          expect(args.slice(5)).toEqual(["--json", "tagName,body,isDraft,isPrerelease"]);
          const release = options.release;
          if (release === undefined)
            throw Object.assign(new Error("Command failed: gh release view"), { stderr: "release not found\n" });
          if (release === "fail")
            throw Object.assign(new Error("Command failed: gh release view"), {
              stderr: "error connecting to api.github.com\ncheck your internet connection",
            });
          return { stdout: typeof release === "string" ? release : JSON.stringify({ tagName: `v${V}`, ...release }) };
        }
        if (args[1] === "create" || args[1] === "edit") {
          state.npmrcAtReleaseWrite = envs.some(
            (e) => typeof e.npm_config_userconfig === "string" && existsSync(e.npm_config_userconfig),
          );
          if (args[1] === "create")
            state.releaseNotes = readFileSync(args[args.indexOf("--notes-file") + 1] as string, "utf8");
          if (options.failReleaseWrite)
            throw Object.assign(new Error(`Command failed: gh release ${args[1]}`), {
              stderr: options.failReleaseWrite,
            });
          return { stdout: "" };
        }
      }
      if (command === "gh" && line === `gh ${commitReadArgs(COMMIT).join(" ")}`) {
        if (options.skills === "fail") throw Object.assign(new Error("Command failed"), { stderr: "HTTP 502" });
        return { stdout: JSON.stringify({ sha: COMMIT, tree: { sha: ROOT_TREE } }) };
      }
      if (command === "gh" && line === `gh ${treeReadArgs(ROOT_TREE).join(" ")}`) {
        const entries = [
          { path: "README.md", type: "blob", sha: "d".repeat(40) },
          { path: "scripts", type: "tree", sha: "e".repeat(40) },
          ...(options.skills === "missing" ? [] : [{ path: "skills", type: "tree", sha: SKILLS_TREE }]),
        ];
        return { stdout: JSON.stringify({ sha: ROOT_TREE, tree: entries }) };
      }
      if (command === "npm" && args[0] === "view" && args[2] === "--json") {
        // Every version read is ANONYMOUS against the public registry (review F6), the pair
        // receipt's observeRelease as much as probeVersion.
        expect(args.slice(3)).toEqual(["--prefer-online", `--userconfig=${devNull}`, ...PINS]);
      }
      if (command === "npm" && args[0] === "view" && args[2] === "--json" && args[1] === `${LAUNCHER}@${V}`) {
        // probeVersion: the X launcher, the only version this script ever reads at X for the launcher.
        if (state.xPublished === "unreadable") throw new Error("ETIMEDOUT reading the registry");
        if (state.xPublished && laggedProbes < (options.lagProbes ?? 0)) {
          laggedProbes++;
          throw Object.assign(new Error("Command failed: npm view"), {
            stderr: `npm error code E404\nnpm error 404 No match found for version ${V}`,
            stdout: JSON.stringify({ error: { code: "E404" } }),
          });
        }
        if (state.xPublished === null)
          throw Object.assign(new Error("Command failed: npm view"), {
            stderr: `npm error code E404\nnpm error 404 No match found for version ${V}`,
            stdout: JSON.stringify({ error: { code: "E404" } }),
          });
        const served = options.publishedIntegrity ?? sri(state.xPublished);
        return { stdout: JSON.stringify([{ name: LAUNCHER, version: V, dist: { integrity: served } }]) };
      }
      if (command === "npm" && args[0] === "view" && args[2] === "--json") {
        // observeRelease: the staged versions, platforms at V and the launcher at RC.
        const spec = args[1] as string;
        const at = spec.lastIndexOf("@");
        const name = spec.slice(0, at);
        const version = spec.slice(at + 1);
        return {
          stdout: JSON.stringify([{ name, version, dist: { integrity: integrity(tarballName(name, version)) } }]),
        };
      }
      if (command === "npm" && args[0] === "pack") {
        expect(args[1]).toBe(`${LAUNCHER}@${RC}`);
        if (state.servedRc === "fail")
          throw Object.assign(new Error("Command failed"), { stderr: "npm error E404\nmore" });
        const into = args[3] as string;
        writeFileSync(join(into, RC_FILE), state.servedRc);
        // npm 12.1.0's real shape: an object keyed by package name (measured against the registry).
        return { stdout: JSON.stringify({ [LAUNCHER]: { id: `${LAUNCHER}@${RC}`, filename: RC_FILE } }) };
      }
      if (command === "npm" && args[0] === "publish") {
        write(args);
        envs.push((opts.env ?? {}) as Record<string, string | undefined>);
        if (options.failPublish) throw new Error("E403 Forbidden");
        state.xPublished = readFileSync(args[1] as string);
        (tags[LAUNCHER] as Record<string, string>).latest = V;
        if (options.failPublishAfterApply) throw new Error("ETIMEDOUT (the registry applied the publish)");
        return { stdout: `+ ${LAUNCHER}@${V}` };
      }
      if (command === "npm" && args[0] === "dist-tag" && args[1] === "add") {
        options.onAdd?.();
        const spec = args[2] as string;
        const at = spec.lastIndexOf("@");
        const name = spec.slice(0, at);
        write(args);
        envs.push((opts.env ?? {}) as Record<string, string | undefined>);
        if (options.failAdd === name && spec.endsWith(`@${V}`)) throw new Error("E403 Forbidden");
        if (options.failRestore === name && !spec.endsWith(`@${V}`)) throw new Error("ETIMEDOUT restoring");
        (tags[name] as Record<string, string>)[args[3] as string] = spec.slice(at + 1);
        if (options.failAfterApply === name && spec.endsWith(`@${V}`))
          throw new Error("ETIMEDOUT (the registry applied the write; the client never heard back)");
        if (name !== LAUNCHER && spec.endsWith(`@${V}`) && ++state.platformsMoved === PLATFORMS.length)
          options.afterPlatforms?.(self);
        return { stdout: "" };
      }
      throw new Error(`unexpected command in test: ${line}`);
    },
    tags,
    calls,
    writes,
    unpinned,
    envs,
    readbacks,
    files,
    state,
  };
  return self;
}

/**
 * The CHANGELOG.md section the v<V> GitHub Release is cut from (LCLI-622). SINCE LCLI-639 these
 * bytes are served as CHANGELOG.md AT the commit v<V> peels to, through the world's fake gh -- the
 * promotion reads no file of its own, so a working-tree copy cannot reach the notes.
 */
const V_NOTES = `### Added\n\n- **Something** (LCLI-0): shipped in ${V}.`;
const CHANGELOG_FIXTURE = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "- Not in any release yet.",
  "",
  `## [${V}] - 2026-09-28`,
  "",
  V_NOTES,
  "",
  `## [${PRIOR}] - 2026-09-01`,
  "",
  "- The prior release.",
  "",
  "[Unreleased]: https://github.com/opum-ai/opum-context/commits/dev",
  "",
].join("\n");

function harness() {
  const dir = mkdtempSync(resolve(tmpdir(), "lore-promote-"));
  const record = join(dir, "promotion-record.json");
  const out: string[] = [];
  const err: string[] = [];
  const go = (
    argv: string[],
    w: World,
    env: Record<string, string | undefined> = { NPM_TOKEN: "" },
    extra: { readbackTempRoot?: string } = {},
  ) => {
    // OCTX-908 / DEC-317 (a21): every promote/dry run needs --without-alias while release-promote
    // (P8c) is unbuilt. The refusal without it has its own tests below.
    const full =
      argv.includes("--rollback") || argv.includes("--release-run") ? [...argv] : [...argv, "--release-run", RUN];
    if (!full.includes("--rollback") && !full.includes("--without-alias")) full.push("--without-alias");
    return main(full, {
      run: w.run,
      env,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      readPackageVersion: async () => V,
      verifyOptions: FAST,
      ...extra,
    });
  };
  return {
    dir,
    record,
    out,
    err,
    go,
    text: () => [...out, ...err].join("\n"),
    readRecord: () => JSON.parse(readFileSync(record, "utf8")) as PromotionRecord,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const platformMoves = (target: string) => PLATFORM_PACKAGES.map((name) => `dist-tag add ${name}@${target} latest`);
const publishLine = (w: World) => `publish ${join(w.state.downloadDir as string, X_FILE)} --tag latest`;

describe("scripts/promote-latest.mjs: the clean case (LCLI-621)", () => {
  test("--promote records every prior latest first, moves six platforms by dist-tag, then publishes X --tag latest LAST", async () => {
    const h = harness();
    const seen: { recordAtFirstWrite: boolean | null } = { recordAtFirstWrite: null };
    const w = world({
      onAdd: () => {
        seen.recordAtFirstWrite ??= existsSync(h.record);
      },
    });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(seen.recordAtFirstWrite).toBe(true);
      // Exactly one publish, the X launcher from the artifact, with --tag latest, after all six moves.
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
      expect(w.writes.filter((line) => line.startsWith("publish "))).toEqual([publishLine(w)]);
      // Every npm call -- every read, the six dist-tag moves, the npm pack and the publish -- carried
      // BOTH registry pins (review F6). Positive control: there were npm calls to check.
      expect(w.calls.filter((c) => c[0] === "npm").length).toBeGreaterThan(20);
      expect(w.unpinned).toEqual([]);
      // The bytes npm now holds for X are the artifact's X launcher, not a repack.
      expect(sha256(w.state.xPublished as Buffer)).toBe(sha256(w.files.get(X_FILE) as Buffer));
      const record = h.readRecord();
      expect(record.kind).toBe(RECORD_KIND);
      expect(record.version).toBe(V);
      expect(record.launcherVersion).toBe(RC);
      expect(record.releaseRunId).toBe(RUN);
      // Seven priors, the launcher's included, so a rollback can restore it by dist-tag.
      expect(record.packages).toEqual(RELEASE_PACKAGES.map((name) => ({ name, priorLatest: PRIOR })));
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(V);
      for (const name of RELEASE_PACKAGES) expect(h.out).toContain(`  ${name}  ${PRIOR}`);
      expect(h.text()).toContain(
        `Pair receipt opum-ai/opum-e2e@main:receipts/pair/${V}.json qualifies lore ${V} with quest ${V}`,
      );
      expect(h.text()).toContain(`Pass-1 receipt opum-ai/opum-e2e@main:receipts/lore/${V}.json binds run ${RUN}`);
      expect(h.text()).toContain(
        `Promoted: latest reads ${V} on all 7 packages, and npm serves ${LAUNCHER}@${V} as ${X_FILE}`,
      );
      // Step 6 ran twice: before any move, and again after the platforms, before the publish.
      const packs = w.calls.filter((c) => c[0] === "npm" && c[1] === "pack");
      expect(packs.length).toBe(2);
      const firstPack = w.calls.findIndex((c) => c[0] === "npm" && c[1] === "pack");
      const lastPack = w.calls.findLastIndex((c) => c[0] === "npm" && c[1] === "pack");
      const firstMove = w.calls.findIndex((c) => c[1] === "dist-tag");
      const lastPlatformMove = w.calls.findLastIndex((c) => c[1] === "dist-tag");
      const publish = w.calls.findIndex((c) => c[1] === "publish");
      expect(firstPack).toBeLessThan(firstMove);
      expect(lastPlatformMove).toBeLessThan(lastPack);
      expect(lastPack).toBeLessThan(publish);
      // LCLI-616: the README read-back ran ONCE, after the publish and after step 7's last read,
      // against the X tarball's OWN package.json and README.md, with the registry pins in its env.
      expect(w.readbacks).toHaveLength(1);
      const readback = w.readbacks[0] as (typeof w.readbacks)[number];
      expect(JSON.parse(readback.packageJson).version).toBe(V);
      expect(readback.readme).toBe(X_README);
      expect(readback.env.npm_config_userconfig).toBe(devNull);
      expect(readback.env.npm_config_registry).toBe(REGISTRY);
      expect(readback.env["npm_config_@opum-ai:registry"]).toBe(REGISTRY);
      const readbackAt = w.calls.findIndex((c) => c[0] === "bash");
      expect(readbackAt).toBeGreaterThan(publish);
      expect(readbackAt).toBeGreaterThan(w.calls.findLastIndex((c) => c[0] === "npm"));
      // The script's own verdict line, printed as it wrote it.
      expect(h.out.some((line) => /^ {2}A4 VERDICT: PASSED /.test(line))).toBe(true);
      // LCLI-618 AC2: the post-latest checklist follows, naming this run, this record and this tag.
      const checklist = h.out.slice(
        h.out.indexOf(`Post-latest checklist for lore ${V} (${POST_LATEST_RUNBOOK_ITEM}):`),
      );
      expect(checklist.length).toBeGreaterThan(10);
      expect(checklist.join("\n")).toContain("1. README read-back: PASSED. It ran automatically; its verdict:");
      // LCLI-622 AC4: the GitHub Release is executed, not printed as an instruction.
      expect(checklist.join("\n")).not.toContain("gh release create v");
      expect(checklist).toContain(
        `  2. GitHub Release for v${V}: DONE. It ran automatically, from CHANGELOG.md's [${V}] section at the commit v${V} peels to; its outcome:`,
      );
      expect(checklist).toContain(`         created release v${V} "Opum Context ${V}", marked latest`);
      // LCLI-616 review F4: the four handshake values, RESOLVED, the skills/ tree through gh api.
      expect(checklist).toContain(`         tag object     ${TAG_OBJECT}`);
      expect(checklist).toContain(`         peeled commit  ${COMMIT}`);
      expect(checklist).toContain(`         skills/ tree   ${SKILLS_TREE}`);
      expect(w.calls).toContainEqual(["gh", ...commitReadArgs(COMMIT)]);
      expect(w.calls).toContainEqual(["gh", ...treeReadArgs(ROOT_TREE)]);
      expect(checklist.join("\n")).toContain(`record Release run ${RUN}, the promotion record ${h.record}`);
    } finally {
      h.cleanup();
    }
  });

  test("--dry-run reads everything, runs step 6 once, prints the record and each move, and writes NOTHING", async () => {
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
      expect(w.writes).toEqual([]);
      expect(existsSync(h.record)).toBe(false);
      // LCLI-616: the README read-back is not run in a dry run, only named.
      expect(w.calls.filter((c) => c[0] === "bash")).toEqual([]);
      expect(w.readbacks).toEqual([]);
      expect(h.out.join("\n")).toContain(`would    bash ${README_READBACK_SCRIPT} against ${X_FILE}'s own`);
      // Nothing moved, so nothing post-latest is due.
      expect(h.out.join("\n")).not.toContain("Post-latest checklist");
      for (const name of PLATFORM_PACKAGES)
        expect(h.out.join("\n")).toContain(
          `would    npm dist-tag add ${name}@${V} latest ${PINS_TEXT}   (now ${PRIOR})`,
        );
      expect(h.out.join("\n")).toContain(
        `would    npm publish ${join(w.state.downloadDir as string, X_FILE)} --tag latest ${PINS_TEXT}`,
      );
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(h.text()).toContain('"priorLatest": "5.6.6"');
      expect(h.text()).toContain("Dry run only: nothing was written, published or tag-moved.");
      expect(w.unpinned).toEqual([]);
      expect(w.calls.filter((c) => c[1] === "pack").length).toBe(1);
      // No credential is even looked up.
      expect(w.calls.some((c) => c[0] === "security")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("an override on the pair receipt proceeds and prints the override verbatim", async () => {
    const h = harness();
    const receipt = goodReceipt();
    receipt.verdict = "NOT QUALIFIED";
    receipt.override = { by: "op", reason: "unbound row", task: "TASK-9", adr: "docs/adr/x.md@abc" };
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], world({ receipt }))).toBe(0);
      expect(h.text()).toContain("!!! QUALIFICATION OVERRIDE IN USE !!!");
      expect(h.text()).toContain('"reason": "unbound row"');
    } finally {
      h.cleanup();
    }
  });

  test("the artifact is downloaded afresh into a private directory, which is removed on exit", async () => {
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
      expect(w.state.downloadDir).not.toBeNull();
      expect(existsSync(w.state.downloadDir as string)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("OCTX-908 / DEC-317 (a21): promote-latest requires --without-alias and records the split", () => {
  const ALIAS_RC_FILE = tarballName(ALIAS_NAME, RC);
  const ALIAS_X_FILE = tarballName(ALIAS_NAME, V);
  const withBothAliases = (files: Map<string, Buffer>) => {
    files.set(ALIAS_RC_FILE, Buffer.from(`alias ${RC}\n`));
    files.set(ALIAS_X_FILE, Buffer.from(`alias ${V}\n`));
    // The real builder writes alias-sha512.txt beside the ten tarballs (release.yml:1120); readArtifact
    // filters to .tgz, so this file is ignored by the ten-name set.
    files.set("alias-sha512.txt", Buffer.from("the builder's alias sha512 list\n"));
  };

  test("without --without-alias it refuses, before any gh/npm read or write, naming P8c/OCTX-838 and the split", async () => {
    for (const mode of ["--dry-run", "--promote"] as const) {
      const shell = harness();
      const w = world();
      const out: string[] = [];
      const err: string[] = [];
      try {
        const code = await main(["--record", shell.record, mode, "--release-run", RUN], {
          run: w.run,
          env: { NPM_TOKEN: "" },
          out: (line: string) => out.push(line),
          err: (line: string) => err.push(line),
          readPackageVersion: async () => V,
          verifyOptions: FAST,
        });
        expect(code).toBe(1);
        expect(out).toEqual([]);
        expect(err.join("\n")).toContain(`Refusing to promote ${V}`);
        expect(err.join("\n")).toContain("release-promote (P8c, OCTX-838) is unbuilt");
        expect(err.join("\n")).toContain(`@opum-ai/lore@${V}`);
        expect(err.join("\n")).toContain("Pass --without-alias");
        expect(err.join("\n")).toContain("Nothing has moved");
        // The flag gate runs before the first read: positive control that it is not an accidental
        // downstream failure.
        expect(w.calls).toEqual([]);
        expect(existsSync(shell.record)).toBe(false);
      } finally {
        shell.cleanup();
      }
    }
  });

  test("with --without-alias: the run summary records the split from the alias names readArtifact found", async () => {
    const shell = harness();
    const w = world({ artifact: withBothAliases });
    const summaryPath = `${shell.dir}/step-summary.md`;
    try {
      expect(
        await shell.go(["--record", shell.record, "--dry-run"], w, { NPM_TOKEN: "", GITHUB_STEP_SUMMARY: summaryPath }),
      ).toBe(0);
      const split = withoutAliasSplitSummary({ version: V, aliases: [ALIAS_RC_FILE, ALIAS_X_FILE] });
      expect(split).toContain(
        `the alias ${ALIAS_NAME} is not promoted and the six platforms plus the launcher ${LAUNCHER} are promoted without it`,
      );
      expect(split).toContain(`alias tarballs found in the artifact: ${ALIAS_RC_FILE}, ${ALIAS_X_FILE}`);
      expect(shell.out).toContain(split);
      // The artifact line prints the aliases it actually found (OCTX-908 AC8).
      const artifactLine = shell.out.find((line) => line.startsWith(`Artifact npm-packages from run ${RUN}:`));
      expect(artifactLine).toContain(`(${ALIAS_RC_FILE}, ${ALIAS_X_FILE})`);
      // The run summary is also recorded to GitHub's step summary when the workflow sets it.
      expect(readFileSync(summaryPath, "utf8")).toContain(split);
      expect(w.writes).toEqual([]);
    } finally {
      shell.cleanup();
    }
  });

  test("with --without-alias: the promotion touches no @opum-ai/lore name and moves only six platforms + the launcher", async () => {
    const shell = harness();
    const w = world({ artifact: withBothAliases });
    try {
      expect(await shell.go(["--record", shell.record, "--promote"], w)).toBe(0);
      expect(w.calls.some((call) => call.join(" ").includes(ALIAS_NAME))).toBe(false);
      expect(w.writes).toHaveLength(PLATFORM_PACKAGES.length + 1);
      expect(shell.out).toContain(withoutAliasSplitSummary({ version: V, aliases: [ALIAS_RC_FILE, ALIAS_X_FILE] }));
    } finally {
      shell.cleanup();
    }
  });

  test("the split summary is built on alias presence: a pre-alias artifact reports none found, not a hard-coded list", async () => {
    const shell = harness();
    const w = world(); // the eight-name pre-alias fixture: no alias tarballs carried
    try {
      expect(await shell.go(["--record", shell.record, "--dry-run"], w)).toBe(0);
      expect(shell.out).toContain(withoutAliasSplitSummary({ version: V, aliases: [] }));
      expect(shell.text()).toContain("alias tarballs found in the artifact: none found");
      expect(shell.text()).not.toContain(ALIAS_RC_FILE);
      expect(shell.text()).not.toContain(ALIAS_X_FILE);
    } finally {
      shell.cleanup();
    }
  });

  test("the split summary reports exactly the one alias an artifact carries", async () => {
    const shell = harness();
    const w = world({
      artifact: (files) => {
        files.set(ALIAS_X_FILE, Buffer.from(`alias ${V}\n`));
      },
    });
    try {
      expect(await shell.go(["--record", shell.record, "--dry-run"], w)).toBe(0);
      expect(shell.out).toContain(withoutAliasSplitSummary({ version: V, aliases: [ALIAS_X_FILE] }));
      expect(shell.text()).toContain(`alias tarballs found in the artifact: ${ALIAS_X_FILE}`);
      expect(shell.text()).not.toContain(ALIAS_RC_FILE);
    } finally {
      shell.cleanup();
    }
  });
});

/** Every refusal below: exit 1, no record written, nothing written to the registry, no credential read. */
function expectRefusedBeforeAnyWrite(h: ReturnType<typeof harness>, w: World) {
  expect(w.writes).toEqual([]);
  expect(existsSync(h.record)).toBe(false);
  expect(w.calls.some((c) => c[0] === "security")).toBe(false);
}

function refusalSuite(title: string, header: string, cases: Array<[string, WorldOptions, string]>) {
  describe(title, () => {
    for (const [label, options, reason] of cases) {
      for (const mode of ["--promote", "--dry-run"] as const) {
        test(`${label} (${mode}): exit 1, no record, no write`, async () => {
          const h = harness();
          const w = world(options);
          try {
            expect(await h.go(["--record", h.record, mode], w)).toBe(1);
            expect(h.err.join("\n")).toContain(header);
            expect(h.err.join("\n")).toContain(reason);
            expectRefusedBeforeAnyWrite(h, w);
          } finally {
            h.cleanup();
          }
        });
      }
    }
  });
}

const edit = (name: string, change: (bytes: Buffer) => Buffer) => (files: Map<string, Buffer>) =>
  files.set(name, change(files.get(name) as Buffer));

refusalSuite("scripts/promote-latest.mjs: the tag and the Release run (LCLI-621)", `Refusing to promote ${V}`, [
  ["no v<version> tag", { tagCommit: null }, `refs/tags/v${V} could not be read (gh: Not Found (HTTP 404))`],
  [
    "a run of another workflow",
    { run: { path: ".github/workflows/ci.yml" } },
    `run ${RUN} is ".github/workflows/ci.yml", not .github/workflows/release.yml`,
  ],
  ["a run of another commit", { run: { head_sha: "e".repeat(40) } }, `but the tag peels to ${COMMIT}`],
  ["a run that did not succeed", { run: { conclusion: "failure" } }, `run ${RUN} concluded "failure", not "success"`],
  ["a run not dispatched", { run: { event: "push" } }, `run ${RUN} was triggered by "push", not "workflow_dispatch"`],
  [
    "a run built from a fork",
    { run: { head_repository: { full_name: "fork/lore-cli" } } },
    `run ${RUN} built "fork/lore-cli"'s code, not opum-ai/opum-context's`,
  ],
  ["an artifact that cannot be downloaded", { downloadFails: true }, "artifact of run 4242 could not be downloaded"],
]);

refusalSuite(
  "scripts/promote-latest.mjs: the artifact must be the eight tarballs of this release (LCLI-621)",
  `the npm-packages artifact of run ${RUN} is not a lore ${V} release`,
  [
    ["no X launcher carried", { artifact: (f) => f.delete(X_FILE) }, `the artifact is missing ${X_FILE}`],
    [
      "an EMPTY download (distinguishable from an old seven-tarball artifact)",
      { artifact: (f) => f.clear() },
      "and holds 0; it holds 0 tarball(s) in all: []",
    ],
    [
      "an old seven-tarball artifact with no rc launcher",
      { artifact: (f) => f.delete(RC_FILE) },
      `it holds 7 tarball(s) in all: ["${X_FILE}",`,
    ],
    [
      "two rc launchers",
      { artifact: (f) => f.set(`opum-ai-context-${V}-rc.3.tgz`, launcher(`${V}-rc.3`)) },
      "must hold exactly one launcher",
    ],
    [
      "an rc with a leading-zero N",
      {
        artifact: (f) => {
          f.set(`opum-ai-context-${V}-rc.02.tgz`, f.get(RC_FILE) as Buffer);
          f.delete(RC_FILE);
        },
      },
      `opum-ai-context-${V}-rc.02.tgz does not name a launcher ${V}-rc.<N>`,
    ],
    [
      "a platform missing",
      { artifact: (f) => f.delete(`opum-ai-context-win32-x64-${V}.tgz`) },
      `the artifact is missing opum-ai-context-win32-x64-${V}.tgz`,
    ],
    [
      "an extra tarball",
      { artifact: (f) => f.set(`opum-ai-context-freebsd-x64-${V}.tgz`, Buffer.from("x")) },
      `the artifact carries opum-ai-context-freebsd-x64-${V}.tgz`,
    ],
    [
      "an X launcher that differs from the rc beyond the version",
      { artifact: edit(X_FILE, () => launcher(V, "an extra line\n")) },
      "launcher equivalence (artifact): package/README.md: content differs beyond",
    ],
  ],
);

type Pass1Doc = {
  commit: string;
  releaseRunId: number;
  tarballs: Record<string, string>;
  launcherVersion?: string;
  launcherSubstitution: { verdict: string; finalTarball: { filename: string; sha256: string } };
};

/** A pass-1 receipt built from the files, then edited. */
const pass1With = (change: (r: Pass1Doc) => void) => (files: Map<string, Buffer>) => {
  const r = goodPass1(files) as unknown as Pass1Doc;
  change(r);
  return r;
};

refusalSuite(
  "scripts/promote-latest.mjs: the pass-1 receipt binds the artifact (LCLI-621)",
  `Refusing to promote ${V}`,
  [
    [
      "no pass-1 receipt (404)",
      { pass1: undefined },
      `no opum-e2e qualification receipt at opum-ai/opum-e2e@main:receipts/lore/${V}.json`,
    ],
    [
      "a commit the tag does not peel to",
      { pass1: pass1With((r) => (r.commit = "e".repeat(40))) },
      `but v${V} peels to "${COMMIT}"`,
    ],
    ["another run", { pass1: pass1With((r) => (r.releaseRunId = 1)) }, `releaseRunId is 1, not ${RUN}`],
    [
      "a staged digest that is not the artifact's",
      { pass1: pass1With((r) => (r.tarballs[RC_FILE] = "0".repeat(64))) },
      `sha256 MISMATCH for ${RC_FILE}`,
    ],
    [
      "no launcherVersion (a pre-amendment receipt)",
      { pass1: pass1With((r) => delete r.launcherVersion) },
      `launcherVersion is undefined, not ${V}-rc.<N>`,
    ],
    [
      "a launcherVersion that is not the artifact's rc",
      { pass1: pass1With((r) => (r.launcherVersion = `${V}-rc.1`)) },
      `launcherVersion is ${V}-rc.1, but the artifact stages the launcher as ${RC}`,
    ],
    [
      "a malformed launcherVersion",
      { pass1: pass1With((r) => (r.launcherVersion = `${V}-rc.0`)) },
      `launcherVersion is "${V}-rc.0", not ${V}-rc.<N>`,
    ],
    [
      "an EIGHT-entry receipt: the X launcher named in tarballs, even at its true digest (e0021c7)",
      {
        pass1: pass1With((r) => {
          r.tarballs[X_FILE] = r.launcherSubstitution.finalTarball.sha256;
        }),
      },
      `tarballs names "${X_FILE}", the built ${V} launcher; a pass-1 receipt's tarballs holds exactly the seven staged packages`,
    ],
    [
      "a MISMATCH launcherSubstitution beside a complete override (no override path for it)",
      {
        pass1: pass1With((r) => {
          r.launcherSubstitution.verdict = "MISMATCH";
          Object.assign(r, {
            verdict: "NOT QUALIFIED",
            override: { by: "op", reason: "r", task: "T-1", adr: "docs/adr/x.md@abc" },
          });
        }),
      },
      'launcherSubstitution.verdict is "MISMATCH", not "MATCH"',
    ],
    [
      "a MISMATCH launcherSubstitution",
      { pass1: pass1With((r) => (r.launcherSubstitution.verdict = "MISMATCH")) },
      'launcherSubstitution.verdict is "MISMATCH", not "MATCH"',
    ],
    [
      "a finalTarball that is a path, not the basename",
      { pass1: pass1With((r) => (r.launcherSubstitution.finalTarball.filename = `final/${X_FILE}`)) },
      `not the basename "${X_FILE}"`,
    ],
    [
      "a finalTarball sha256 that is not the artifact's X launcher",
      { pass1: pass1With((r) => (r.launcherSubstitution.finalTarball.sha256 = "9".repeat(64))) },
      `launcherSubstitution.finalTarball.sha256 is "${"9".repeat(64)}"`,
    ],
  ],
);

refusalSuite(
  "scripts/promote-latest.mjs refuses without a verifying pair receipt",
  `Refusing to promote ${V}: no opum-e2e pair receipt qualifies`,
  [
    [
      "no receipt (404)",
      { receipt: undefined },
      "no opum-e2e pair receipt at opum-ai/opum-e2e@main:receipts/pair/5.6.7.json (gh: Not Found (HTTP 404))",
    ],
    ["a malformed receipt", { receipt: "{ nope" }, "no opum-e2e pair receipt at"],
    [
      "step 1: an unknown kind",
      { receipt: { ...goodReceipt(), kind: "opum.qualification-receipt.v1" } },
      "kind must be opum.pair-qualification-receipt.v1",
    ],
    [
      "step 2: NOT QUALIFIED, no override",
      { receipt: { ...goodReceipt(), verdict: "NOT QUALIFIED" } },
      'verdict is "NOT QUALIFIED"',
    ],
    [
      "step 2: a partial override",
      { receipt: { ...goodReceipt(), verdict: "NOT QUALIFIED", override: { by: "x", reason: "y" } } },
      "missing or empty: task, adr",
    ],
    [
      "step 3: another lore version",
      {
        receipt: (() => {
          const r = goodReceipt() as { pair: { lore: Record<string, unknown> } };
          r.pair.lore.version = "5.6.6";
          return r;
        })(),
      },
      'pair.lore.version is "5.6.6"',
    ],
    [
      "step 3: another quest version (a different pairing)",
      {
        receipt: (() => {
          const r = goodReceipt() as { pair: { quest: Record<string, unknown> } };
          r.pair.quest.version = "5.6.8";
          return r;
        })(),
      },
      'pair.quest.version is "5.6.8"',
    ],
    ["step 3: a commit the tag does not peel to", { receipt: goodReceipt("e".repeat(40)) }, `resolves to "${COMMIT}"`],
    [
      "installedFrom not the registry",
      { receipt: { ...goodReceipt(), installedFrom: { lore: { source: "candidate" } } } },
      'installedFrom.lore.source is "candidate"',
    ],
    [
      "step 4: a missing platform archive",
      {
        receipt: (() => {
          const r = goodReceipt() as { pair: { lore: { tarballs: Record<string, unknown> } } };
          delete r.pair.lore.tarballs[`opum-ai-context-linux-x64-${V}.tgz`];
          return r;
        })(),
      },
      `opum-ai-context-linux-x64-${V}.tgz: not in the pair receipt`,
    ],
    [
      "step 4: a digest npm does not serve",
      {
        receipt: (() => {
          const r = goodReceipt() as { pair: { lore: { tarballs: Record<string, unknown> } } };
          r.pair.lore.tarballs[`opum-ai-context-linux-arm64-${V}.tgz`] = { distIntegrity: "sha512-else" };
          return r;
        })(),
      },
      "qualified sha512-else, npm serves",
    ],
    [
      "step 5: no launcherVersion (a pre-amendment receipt)",
      {
        receipt: (() => {
          const r = goodReceipt() as { pair: { lore: Record<string, unknown> } };
          delete r.pair.lore.launcherVersion;
          return r;
        })(),
      },
      `pair.lore.launcherVersion is undefined, not ${V}-rc.<N>`,
    ],
    [
      "step 5: a launcherVersion that is not the artifact's rc",
      {
        receipt: (() => {
          const r = goodReceipt() as {
            pair: { lore: { launcherVersion?: string; tarballs: Record<string, unknown> } };
          };
          r.pair.lore.launcherVersion = `${V}-rc.1`;
          const rc1 = `opum-ai-context-${V}-rc.1.tgz`;
          r.pair.lore.tarballs[rc1] = { distIntegrity: integrity(rc1) };
          delete r.pair.lore.tarballs[RC_FILE];
          return r;
        })(),
      },
      `pair.lore.launcherVersion is ${V}-rc.1, but the Release run's artifact stages the launcher as "${RC}"`,
    ],
  ],
);

refusalSuite(
  "scripts/promote-latest.mjs: step 6 before anything moves (LCLI-621)",
  `Refusing to promote ${V}: the ${V} launcher is not the rc npm serves with only its version substituted`,
  [
    [
      "npm serves the rc as other bytes than the artifact's",
      { servedRc: launcher(RC, "restaged\n") },
      `npm serves ${LAUNCHER}@${RC} as sha256`,
    ],
    [
      "the served rc cannot be downloaded",
      { servedRc: "fail" },
      `${LAUNCHER}@${RC} could not be downloaded from the registry (npm error E404)`,
    ],
    // Step 6 is a live computation, not a receipt field: overrides on BOTH receipts waive nothing
    // there (opum-cli-e2e receipts/README.md at e0021c7, reader step 6).
    [
      "a served rc of other bytes while BOTH receipts carry complete overrides",
      {
        servedRc: launcher(RC, "restaged\n"),
        receipt: {
          ...goodReceipt(),
          verdict: "NOT QUALIFIED",
          override: { by: "op", reason: "r", task: "T-1", adr: "docs/adr/x.md@abc" },
        },
        pass1: pass1With((r) =>
          Object.assign(r, {
            verdict: "NOT QUALIFIED",
            override: { by: "op", reason: "r", task: "T-1", adr: "docs/adr/x.md@abc" },
          }),
        ),
      },
      `npm serves ${LAUNCHER}@${RC} as sha256`,
    ],
    // Equivalent entries at another gzip level: only the sha256 identity clause can see this.
    [
      "npm serves a REPACK of the rc (same entries, other bytes)",
      { servedRc: launcher(RC, "", 1) },
      `npm serves ${LAUNCHER}@${RC} as sha256`,
    ],
  ],
);

describe("scripts/promote-latest.mjs: X already on npm (a resume, LCLI-621)", () => {
  test("X on npm as exactly the artifact's bytes: the tag moves, nothing is republished", async () => {
    const h = harness();
    const w = world({ xPublished: artifact().get(X_FILE) as Buffer });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(w.writes).toEqual([...platformMoves(V), `dist-tag add ${LAUNCHER}@${V} latest`]);
      expect(h.text()).toContain("already on npm as the artifact's bytes; tag moved");
    } finally {
      h.cleanup();
    }
  });

  for (const mode of ["--promote", "--dry-run"] as const) {
    test(`X on npm as OTHER bytes refuses before anything moves (${mode})`, async () => {
      const h = harness();
      const w = world({ xPublished: launcher(V, "someone else's\n") });
      try {
        expect(await h.go(["--record", h.record, mode], w)).toBe(1);
        expect(h.err.join("\n")).toContain(`${LAUNCHER}@${V} is already on the registry as sha512-`);
        expect(h.err.join("\n")).toContain("this needs a new version, not a rerun. Do NOT run npm unpublish.");
        expectRefusedBeforeAnyWrite(h, w);
      } finally {
        h.cleanup();
      }
    });
  }

  test("an unreadable registry is not read as 'X is absent': it refuses before anything moves", async () => {
    const h = harness();
    const w = world({ xPublished: "unreadable" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(h.err.join("\n")).toContain(`npm view ${LAUNCHER}@${V} failed with something other than npm's not-found`);
      expectRefusedBeforeAnyWrite(h, w);
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: step 6 re-runs after the platform move (LCLI-621)", () => {
  test("npm serving another rc by then: no publish, and every moved latest is restored, the launcher's included", async () => {
    const h = harness();
    const w = world({
      afterPlatforms: (self) => {
        self.state.servedRc = launcher(RC, "swapped after the platforms moved\n");
      },
    });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(w.writes.some((line) => line.startsWith("publish "))).toBe(false);
      expect(w.writes).toEqual([
        ...platformMoves(V),
        ...platformMoves(PRIOR),
        `dist-tag add ${LAUNCHER}@${PRIOR} latest`,
      ]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(h.err.join("\n")).toContain(`PROMOTION FAILED at ${LAUNCHER}`);
      expect(h.text()).toContain("step 6 no longer holds against the registry");
      expect(h.err.join("\n")).toContain("Nothing was unpublished.");
    } finally {
      h.cleanup();
    }
  });

  test("the X tarball REPACKED on disk by then: equivalent entries, but not the receipt's finalTarball bytes, so no publish", async () => {
    const h = harness();
    const repacked = launcher(V, "", 1);
    // The repack changes only the bytes, never an entry: the equivalence gate alone would pass it.
    expect(sha256(repacked)).not.toBe(sha256(launcher(V)));
    const w = world({
      afterPlatforms: (self) => {
        writeFileSync(join(self.state.downloadDir as string, X_FILE), repacked);
      },
    });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(w.writes.some((line) => line.startsWith("publish "))).toBe(false);
      expect(h.text()).toContain(`${X_FILE} hashes to sha256`);
      expect(h.text()).toContain("the pass-1 receipt's launcherSubstitution.finalTarball.sha256 is");
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: step 7 and the README read-back (LCLI-621, LCLI-616)", () => {
  test("npm serving X as other bytes after the publish fails, without rolling back or unpublishing", async () => {
    const h = harness();
    const w = world({ publishedIntegrity: "sha512-somethingelse" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(h.err.join("\n")).toContain(
        `${LAUNCHER}@${V}: npm serves sha512-somethingelse, the artifact's ${X_FILE} is sha512-`,
      );
      expect(h.err.join("\n")).toContain("Do NOT run npm unpublish.");
      // Review F5: a step-7 failure restores nothing by itself, and names the rollback as the remedy.
      expect(h.err.join("\n")).toContain(`node scripts/promote-latest.mjs --rollback ${h.record}`);
      expect(h.err.join("\n")).toContain(
        "restore every latest with `node scripts/promote-latest.mjs --rollback <record>`",
      );
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
      // A step-7 failure is a real failure (exit 1), and the read-back never runs after one.
      expect(w.readbacks).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  // LCLI-616, OPAG-474 AC3. The read-back failing is NOT a failed promotion: everything above it is
  // complete and verified. So it exits with a code of its own (3, never a refusal's 1), rolls
  // nothing back, writes nothing after it, and says in as many words not to roll back.
  test("DID NOT PASS (the real script: empty, packument lists X): exit 3, nothing rolled back or written after, do NOT roll back", async () => {
    const h = harness();
    const w = world({ readback: "empty-listed" });
    try {
      const code = await h.go(["--record", h.record, "--promote"], w);
      expect(README_READBACK_EXIT).toBe(3);
      expect(code).toBe(README_READBACK_EXIT);
      // Exactly the promotion's writes, and nothing after the read-back: no rollback, no tag move.
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
      const readbackAt = w.calls.findIndex((c) => c[0] === "bash");
      expect(readbackAt).toBeGreaterThan(-1);
      expect(w.calls.slice(readbackAt + 1).filter((c) => c[1] === "dist-tag" || c[1] === "publish")).toEqual([]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(V);
      const errText = h.err.join("\n");
      expect(errText).toContain("!!! THE README READ-BACK DID NOT PASS. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!");
      expect(errText).toContain("Do NOT run --rollback, and do NOT unpublish");
      expect(errText).toContain("The fix is the NEXT release.");
      // LCLI-626 N2: every printed command is pinned as the script's own reads are.
      const reread = readbackRereadCommands(V, X_FILE);
      expect(h.err).toContain(`    ${reread.size}`);
      expect(h.err).toContain(`    ${reread.view}`);
      // F8e: the read-back's own re-run command, since re-running --promote is not the way back to it.
      expect(h.err).toContain(`    ${reread.rerun}`);
      if (devNull === "/dev/null") {
        expect(errText).toContain(`npm view ${LAUNCHER} readme --userconfig=/dev/null ${PINS_TEXT} | wc -c`);
        expect(errText).toContain(
          `npm pack ${LAUNCHER}@${V} --userconfig=/dev/null ${PINS_TEXT} && tar -xzf ${X_FILE} && cd package && env npm_config_userconfig=/dev/null npm_config_registry=${REGISTRY} npm_config_@opum-ai:registry=${REGISTRY} bash `,
        );
      }
      // F8b: the Promoted line no longer offers --rollback as a remedy right above "Do NOT run --rollback".
      expect(h.out.join("\n")).not.toContain("Rollback: node scripts/promote-latest.mjs --rollback");
      expect(h.out.join("\n")).toContain("a README read-back result is never a reason to use it");
      // F1: the verdict carried into the checklist is the script's VERDICT line -- not its last line,
      // which on this path is "... | wc -c" prose.
      const verdict =
        "A4 VERDICT: FAILED no readme for @opum-ai/context after 0s, and the packument already lists 5.6.7 (OPAG-474)";
      if (process.platform !== "win32") {
        expect(realReadback("empty-listed").stdout.trimEnd().split("\n").at(-1)).toBe(verdict);
        expect(h.out).toContain(`         ${verdict}`);
      }
      expect(h.out).toContain(
        "  1. README read-back: DID NOT PASS (see above; do NOT roll back). It ran automatically; its verdict:",
      );
      // LCLI-622: the release was cut before the read-back, and is reported DONE beside its failure.
      expect(h.out.join("\n")).toContain(`2. GitHub Release for v${V}: DONE.`);
      expect(h.out.join("\n")).not.toContain("gh release create v");
    } finally {
      h.cleanup();
    }
  });

  // F1's other path: the checker's findings print (on stderr) AFTER the ::error:: line, so "the last
  // line of the output" is a checker finding. The verdict line is still what reaches the checklist.
  test("DID NOT PASS (the real script: a page matching no release): the verdict is the VERDICT line, not a checker finding", async () => {
    const h = harness();
    const w = world({ readback: "mismatch" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(README_READBACK_EXIT);
      if (process.platform !== "win32") {
        const real = realReadback("mismatch");
        expect(real.code).toBe(1);
        // Positive control on the premise: the combined output's last line is NOT the verdict.
        expect(`${real.stdout}${real.stderr}`.trimEnd().split("\n").at(-1)).not.toMatch(/^A4 VERDICT: /);
        expect(h.out).toContain(
          `         A4 VERDICT: FAILED the package readme for @opum-ai/context satisfies neither 5.6.7's assertions nor ${PRIOR}'s`,
        );
      }
      expect(h.out.join("\n")).toContain("1. README read-back: DID NOT PASS");
    } finally {
      h.cleanup();
    }
  });

  // F2 and F3: an empty readme on a packument that does not list X yet is lag not ruled out -- NOT
  // CONFIRMED, never a PASSED, and not an OPAG-474 claim. It exits 3 as DID NOT PASS does: the
  // readme is unproven, and the remedy is the same (see README_READBACK_EXIT).
  test("NOT CONFIRMED (the real script: empty, X not in the packument yet): exit 3, labelled NOT CONFIRMED, re-read by hand", async () => {
    const h = harness();
    const w = world({ readback: "empty-unlisted" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(README_READBACK_EXIT);
      const errText = h.err.join("\n");
      expect(errText).toContain(
        "!!! THE README READ-BACK DID NOT CONFIRM THE README. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!",
      );
      expect(errText).toContain("Nothing was proven either way. Re-read it by hand");
      expect(errText).not.toContain("DID NOT PASS");
      expect(h.out).toContain(
        "  1. README read-back: NOT CONFIRMED (see above: re-read it by hand; do NOT roll back). It ran automatically; its verdict:",
      );
      if (process.platform !== "win32")
        expect(h.out).toContain(
          "         A4 VERDICT: NOT-CONFIRMED lag not ruled out: 5.6.7 not yet in the packument, which serves no readme for @opum-ai/context after 0s",
        );
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
    } finally {
      h.cleanup();
    }
  });

  // F8c: a script that could not start is a tooling failure, NOT CONFIRMED, never an OPAG-474 claim.
  test("a read-back that could not run at all: NOT CONFIRMED, a tooling failure, exit 3, and no OPAG-474 claim", async () => {
    const h = harness();
    const w = world({ readback: "spawn" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(README_READBACK_EXIT);
      const errText = h.err.join("\n");
      expect(errText).toContain("(A TOOLING FAILURE, NOT A FINDING ABOUT THE PAGE)");
      expect(errText).toContain(
        "tooling failure, nothing was verified: the read-back printed no verdict line (exit ENOENT)",
      );
      expect(errText).toContain("spawn bash ENOENT");
      expect(errText).not.toContain("OPAG-474");
      expect(h.out.join("\n")).toContain("1. README read-back: NOT CONFIRMED");
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
    } finally {
      h.cleanup();
    }
  });

  // F8d: a temp directory that cannot be made used to throw out of main as exit 2, after the
  // promotion, with no do-not-roll-back message and no checklist. It is the same tooling path now.
  test("a read-back whose temp directory cannot be made: NOT CONFIRMED, exit 3, the message and the checklist", async () => {
    const h = harness();
    const w = world();
    try {
      const code = await h.go(
        ["--record", h.record, "--promote"],
        w,
        { NPM_TOKEN: "" },
        {
          readbackTempRoot: join(h.dir, "does", "not", "exist"),
        },
      );
      expect(code).toBe(README_READBACK_EXIT);
      expect(w.readbacks).toEqual([]);
      expect(h.err.join("\n")).toContain("tooling failure, nothing was verified: the read-back could not be set up (");
      expect(h.err.join("\n")).toContain("Do NOT run --rollback");
      expect(h.out.join("\n")).toContain(`Post-latest checklist for lore ${V}`);
    } finally {
      h.cleanup();
    }
  });

  test("REGISTRY_WINDOW_SECONDS passes through to the read-back, and the registry pins are forced over the caller's", async () => {
    const h = harness();
    const w = world();
    try {
      const env = {
        NPM_TOKEN: "",
        REGISTRY_WINDOW_SECONDS: "7",
        npm_config_registry: "http://127.0.0.1:9/",
        "NPM_CONFIG_@OPUM-AI:REGISTRY": "http://127.0.0.1:9/",
      };
      expect(await h.go(["--record", h.record, "--promote"], w, env)).toBe(0);
      const readback = w.readbacks[0] as (typeof w.readbacks)[number];
      expect(readback.env.REGISTRY_WINDOW_SECONDS).toBe("7");
      expect(readback.env.npm_config_registry).toBe(REGISTRY);
      expect(readback.env["NPM_CONFIG_@OPUM-AI:REGISTRY"]).toBeUndefined();
      expect(h.out.join("\n")).toContain("It re-reads for up to 7s; its output prints when it finishes.");
    } finally {
      h.cleanup();
    }
  });

  // F7: npm reads NPM_CONFIG_* as well as npm_config_*, and the uppercase scope key beat the pin.
  test("unit: readbackEnv drops every inherited npm config variable, in any case, then pins", () => {
    expect(
      readbackEnv({
        KEEP: "1",
        "npm_config_@opum-ai:registry": "http://mirror/",
        "NPM_CONFIG_@OPUM-AI:REGISTRY": "http://mirror/",
        NPM_CONFIG_REGISTRY: "http://mirror/",
        Npm_Config_Userconfig: "/home/me/.npmrc",
        npm_config_cache: "/x",
      }),
    ).toEqual({
      KEEP: "1",
      npm_config_userconfig: devNull,
      npm_config_registry: REGISTRY,
      "npm_config_@opum-ai:registry": REGISTRY,
    });
  });

  // LCLI-626 N2. The commands printed on exit 3 are what an operator pastes; unpinned, a ~/.npmrc
  // `@opum-ai:registry` would answer them and the operator would record a mirror as the public page.
  test("unit: the printed re-read commands carry the same pins as the script's own npm reads and the read-back's env", () => {
    const reread = readbackRereadCommands(V, X_FILE);
    // The npm flags the script's own anonymous reads end with, verbatim.
    const anonymous = versionReadArgs("x").slice(-3);
    expect(anonymous).toEqual([`--userconfig=${devNull}`, ...PINS]);
    const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word}'`);
    const flags = anonymous.map(quote).join(" ");
    expect(reread.view).toBe(`npm view ${LAUNCHER} readme ${flags}`);
    expect(reread.size).toBe(`npm view ${LAUNCHER} readme ${flags} | wc -c`);
    expect(reread.rerun).toContain(`npm pack ${LAUNCHER}@${V} ${flags} && tar -xzf ${X_FILE} && cd package && env `);
    // The script itself calls `npm view` with no flags, so it gets readbackEnv's three variables.
    const pins = Object.entries(readbackEnv({})).map(([key, value]) => quote(`${key}=${value}`));
    expect(pins).toHaveLength(3);
    expect(reread.rerun).toContain(`env ${pins.join(" ")} bash `);
    expect(reread.rerun.endsWith(quote(README_READBACK_SCRIPT))).toBe(true);
    if (devNull === "/dev/null") {
      expect(reread.view).toBe(`npm view ${LAUNCHER} readme --userconfig=/dev/null ${PINS_TEXT}`);
      expect(reread.rerun).toContain(
        `env npm_config_userconfig=/dev/null npm_config_registry=${REGISTRY} npm_config_@opum-ai:registry=${REGISTRY} bash `,
      );
    }
  });

  // The runner-injected tests above prove what promote does with the real script's output; these
  // run the REAL script through the REAL runner, against a stub `npm` on PATH, so the wiring itself
  // -- the script's path, its cwd holding the tarball's own files, the env pins reaching npm, and the
  // script's exit code and verdict line arriving intact -- is measured rather than assumed.
  describeOnPosix("the real read-back script, through the real runner", () => {
    function stubNpm(readme: string, versions: string[]) {
      const dir = mkdtempSync(resolve(tmpdir(), "lore-readback-npm-"));
      writeFileSync(join(dir, "packument.json"), JSON.stringify([{ readme, versions }]));
      writeFileSync(join(dir, "versions.json"), JSON.stringify(versions));
      writeFileSync(join(dir, "readme.txt"), readme);
      writeFileSync(
        join(dir, "npm"),
        [
          "#!/usr/bin/env bash",
          `env | grep -i '^npm_config_' | sort > "${join(dir, "seen-env")}"`,
          `case " $* " in *" readme versions "*) cat "${join(dir, "packument.json")}"; exit 0 ;; esac`,
          `for a in "$@"; do [ "$a" = versions ] && { cat "${join(dir, "versions.json")}"; exit 0; }; done`,
          `printf '%s' "$(cat "${join(dir, "readme.txt")}")"`,
        ].join("\n"),
        { mode: 0o755 },
      );
      return dir;
    }
    const final = async () => {
      const dir = mkdtempSync(resolve(tmpdir(), "lore-readback-x-"));
      const path = join(dir, X_FILE);
      writeFileSync(path, launcher(V));
      return { filename: X_FILE, path, sha256: "", integrity: "" };
    };
    const env = (bin: string, extra: Record<string, string> = {}) => ({
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      REGISTRY_WINDOW_SECONDS: "0",
      ...extra,
    });

    test("the X tarball's own README served back byte-equal: PASSED, and only the pins reach npm", async () => {
      const bin = stubNpm(X_README.trimEnd(), [PRIOR, V]);
      const result = await runReadmeReadback({
        final: await final(),
        env: env(bin, { "NPM_CONFIG_@OPUM-AI:REGISTRY": "http://127.0.0.1:9/" }),
      });
      expect(result.state).toBe(READBACK_PASSED);
      expect(result.verdict).toMatch(
        /^A4 VERDICT: PASSED the package readme for @opum-ai\/context is byte-equal to 5\.6\.7's/,
      );
      const seen = readFileSync(join(bin, "seen-env"), "utf8").trim().split("\n");
      expect(seen).toEqual([
        `npm_config_@opum-ai:registry=${REGISTRY}`,
        `npm_config_registry=${REGISTRY}`,
        `npm_config_userconfig=${devNull}`,
      ]);
    });

    test("empty, on a packument listing X: DID NOT PASS with the script's exit 1 and its VERDICT line", async () => {
      const bin = stubNpm("", [PRIOR, V]);
      const result = await runReadmeReadback({ final: await final(), env: env(bin) });
      expect(result.state).toBe(READBACK_FAILED);
      expect(result.code).toBe(1);
      expect(result.verdict).toBe(
        "A4 VERDICT: FAILED no readme for @opum-ai/context after 0s, and the packument already lists 5.6.7 (OPAG-474)",
      );
    });

    test("empty, on a packument not listing X yet: NOT CONFIRMED with the script's exit 0", async () => {
      const bin = stubNpm("", [PRIOR]);
      const result = await runReadmeReadback({ final: await final(), env: env(bin) });
      expect(result.state).toBe(READBACK_NOT_CONFIRMED);
      expect(result.code).toBe(0);
      expect(result.tooling).toBe(false);
      expect(result.verdict).toMatch(/^A4 VERDICT: NOT-CONFIRMED lag not ruled out: 5\.6\.7 not yet in the packument/);
    });
  });
});

// ── The skills/ tree for the LCLI-469 handshake (LCLI-616 review F4) ─────────────────────────────
describe("scripts/promote-latest.mjs: resolveSkillsTree", () => {
  const through = (answers: Record<string, unknown>) => {
    const calls: string[] = [];
    const run = async (command: string, args: string[]) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      if (!(line in answers))
        throw Object.assign(new Error("Command failed"), { stderr: `gh: Not Found (HTTP 404) ${line}` });
      return { stdout: JSON.stringify(answers[line]) };
    };
    return { run, calls };
  };
  const commitLine = `gh ${commitReadArgs(COMMIT).join(" ")}`;
  const treeLine = `gh ${treeReadArgs(ROOT_TREE).join(" ")}`;

  test("resolves commit -> root tree -> the skills entry, through the pinned gh api reads", async () => {
    const { run, calls } = through({
      [commitLine]: { sha: COMMIT, tree: { sha: ROOT_TREE } },
      [treeLine]: {
        sha: ROOT_TREE,
        truncated: false,
        tree: [
          { path: "skills.md", type: "blob", sha: "1".repeat(40) },
          { path: "skills", type: "tree", sha: SKILLS_TREE },
        ],
      },
    });
    expect(await resolveSkillsTree(COMMIT, { run })).toEqual({ sha: SKILLS_TREE });
    expect(calls).toEqual([commitLine, treeLine]);
    expect(commitReadArgs(COMMIT)).toEqual([
      "api",
      "--hostname",
      "github.com",
      `repos/opum-ai/opum-context/git/commits/${COMMIT}`,
    ]);
  });

  test("a root tree without a skills/ TREE, an unreadable read, or a malformed answer is an error, never a guess", async () => {
    const noSkills = through({
      [commitLine]: { sha: COMMIT, tree: { sha: ROOT_TREE } },
      [treeLine]: { sha: ROOT_TREE, tree: [{ path: "skills", type: "blob", sha: SKILLS_TREE }] },
    });
    expect(await resolveSkillsTree(COMMIT, { run: noSkills.run })).toEqual({
      error: `root tree ${ROOT_TREE} of ${COMMIT} has no skills/ tree entry`,
    });
    const unreadable = through({});
    expect(await resolveSkillsTree(COMMIT, { run: unreadable.run })).toEqual({
      error: `gh: Not Found (HTTP 404) ${commitLine}`,
    });
    const malformed = through({ [commitLine]: { sha: COMMIT, tree: {} } });
    expect(await resolveSkillsTree(COMMIT, { run: malformed.run })).toEqual({
      error: `commit ${COMMIT} did not read as a commit with a tree`,
    });
  });

  // LCLI-626 N3, as resolveTagCommit's LCLI-613 review N5: an answer about another object, even one
  // carrying a well-formed skills/ entry, never resolves the handshake value.
  test("an answer about a DIFFERENT commit or tree is an error naming both, never the skills/ it lists", async () => {
    const OTHER = "9".repeat(40);
    const skillsTree = { tree: [{ path: "skills", type: "tree", sha: SKILLS_TREE }] };
    const wrongCommit = through({
      [commitLine]: { sha: OTHER, tree: { sha: ROOT_TREE } },
      [treeLine]: { sha: ROOT_TREE, ...skillsTree },
    });
    expect(await resolveSkillsTree(COMMIT, { run: wrongCommit.run })).toEqual({
      error: `asked for commit ${COMMIT}, the API answered for "${OTHER}"`,
    });
    expect(wrongCommit.calls).toEqual([commitLine]);
    const noCommitSha = through({
      [commitLine]: { tree: { sha: ROOT_TREE } },
      [treeLine]: { sha: ROOT_TREE, ...skillsTree },
    });
    expect(await resolveSkillsTree(COMMIT, { run: noCommitSha.run })).toEqual({
      error: `asked for commit ${COMMIT}, the API answered for null`,
    });
    const wrongTree = through({
      [commitLine]: { sha: COMMIT, tree: { sha: ROOT_TREE } },
      [treeLine]: { sha: OTHER, ...skillsTree },
    });
    expect(await resolveSkillsTree(COMMIT, { run: wrongTree.run })).toEqual({
      error: `asked for root tree ${ROOT_TREE} of ${COMMIT}, the API answered for "${OTHER}"`,
    });
    const noTreeSha = through({ [commitLine]: { sha: COMMIT, tree: { sha: ROOT_TREE } }, [treeLine]: skillsTree });
    expect(await resolveSkillsTree(COMMIT, { run: noTreeSha.run })).toEqual({
      error: `asked for root tree ${ROOT_TREE} of ${COMMIT}, the API answered for null`,
    });
  });

  test("a TRUNCATED root tree is named as truncated, never as 'has no skills/ tree entry', listed or not", async () => {
    for (const tree of [
      [{ path: "README.md", type: "blob", sha: "d".repeat(40) }],
      [{ path: "skills", type: "tree", sha: SKILLS_TREE }],
    ]) {
      const truncated = through({
        [commitLine]: { sha: COMMIT, tree: { sha: ROOT_TREE } },
        [treeLine]: { sha: ROOT_TREE, truncated: true, tree },
      });
      expect(await resolveSkillsTree(COMMIT, { run: truncated.run })).toEqual({
        error: `root tree ${ROOT_TREE} of ${COMMIT} came back truncated from the API, so its skills/ entry was not read`,
      });
    }
  });

  test("promote prints an unresolved skills/ tree as NOT RESOLVED with the by-hand command, and still exits 0", async () => {
    const h = harness();
    const w = world({ skills: "missing" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(h.out).toContain(
        `         skills/ tree   NOT RESOLVED (root tree ${ROOT_TREE} of ${COMMIT} has no skills/ tree entry); resolve it by hand: git rev-parse '${COMMIT}:skills'`,
      );
    } finally {
      h.cleanup();
    }
  });
});

// ── The post-latest checklist (LCLI-618 AC2) ─────────────────────────────────────────────────────
// What is due once `latest` reads X used to be printed by publish-release.sh after STAGING. It is
// printed here now, when --promote finishes, and the runbook item it cites must carry the same list.
describe("scripts/promote-latest.mjs: the post-latest checklist (LCLI-618)", () => {
  const PASSED_VERDICT =
    "A4 VERDICT: PASSED the package readme for @opum-ai/context is byte-equal to 1.2.3's packed README.md (1 read(s))";
  const args = {
    version: "1.2.3",
    releaseRunId: "777",
    recordPath: "/tmp/rec.json",
    tagObject: TAG_OBJECT,
    commit: COMMIT,
    skillsTree: { sha: SKILLS_TREE },
    readback: { state: READBACK_PASSED, verdict: PASSED_VERDICT },
    githubRelease: {
      ok: true,
      action: "created",
      detail: 'created release v1.2.3 "Opum Context 1.2.3", marked latest',
    },
  };
  const notCut = {
    ok: false,
    action: "none",
    detail: "could not create release v1.2.3: HTTP 403: Resource not accessible by integration",
  };

  test("pinned: the five steps, in order, naming this version, run, record and the four handshake values", () => {
    expect(postLatestChecklist(args)).toEqual([
      "",
      "Post-latest checklist for lore 1.2.3 (docs/runbooks/release-publishing.md, section 3, item 8):",
      "  1. README read-back: PASSED. It ran automatically; its verdict:",
      `         ${PASSED_VERDICT}`,
      "     Record that line in the release-truth record (item 5).",
      "  2. GitHub Release for v1.2.3: DONE. It ran automatically, from CHANGELOG.md's [1.2.3] section at the commit v1.2.3 peels to; its outcome:",
      '         created release v1.2.3 "Opum Context 1.2.3", marked latest',
      "  3. Tell quest-cli that lore 1.2.3 is live on latest; tell opum-e2e the same, for information; and",
      "     opum-agent, whose go this was. Resolve each session with ListAgents and match on repository;",
      "     session names change on every restart.",
      "  4. The LCLI-469 marketplace handshake, second message: tell opum-marketplace that dist-tags.latest now reads",
      "     1.2.3, and send these four values again, to be re-resolved rather than trusted:",
      "         tag            v1.2.3",
      `         tag object     ${TAG_OBJECT}`,
      `         peeled commit  ${COMMIT}`,
      `         skills/ tree   ${SKILLS_TREE}`,
      "     The pin bump must also regenerate the consumer's committed OKF schemas: run lore schema export under",
      "     this lore version (for example, npx --yes @opum-ai/context@1.2.3 schema export) and commit the result",
      "     with the pin bump, or the consumer's lore check goes red with exit 6.",
      "  5. Update docs/reference/lore-cli-release-truth.md: REPLACE its current-state claim so it states",
      "     1.2.3 is released, and record Release run 777, the promotion record /tmp/rec.json, the",
      "     read-back verdict above, and HOW the release was staged. A staging by scripts/publish-release.sh",
      "     carries no provenance attestation; say so rather than let a reader infer it.",
    ]);
  });

  test("three read-back states, three labels; a lightweight tag says so", () => {
    const label = (state: string) => postLatestChecklist({ ...args, readback: { state, verdict: "v" } })[2];
    expect(label(READBACK_PASSED)).toBe("  1. README read-back: PASSED. It ran automatically; its verdict:");
    expect(label(READBACK_NOT_CONFIRMED)).toBe(
      "  1. README read-back: NOT CONFIRMED (see above: re-read it by hand; do NOT roll back). It ran automatically; its verdict:",
    );
    expect(label(READBACK_FAILED)).toBe(
      "  1. README read-back: DID NOT PASS (see above; do NOT roll back). It ran automatically; its verdict:",
    );
    expect(postLatestChecklist({ ...args, tagObject: null })).toContain(
      "         tag object     none: v1.2.3 is a lightweight tag",
    );
  });

  test("LCLI-622: item 2 reports a release that was NOT cut, with the repair command, and never gh release create", () => {
    const lines = postLatestChecklist({ ...args, githubRelease: notCut });
    const at = lines.indexOf(
      "  2. GitHub Release for v1.2.3: NOT CUT (see above; do NOT roll back). It ran automatically, from CHANGELOG.md's [1.2.3] section at the commit v1.2.3 peels to; its outcome:",
    );
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 4)).toEqual([
      `         ${notCut.detail}`,
      "     Fix the cause, then cut it by hand and record that you did:",
      "         node scripts/github-release.mjs --version 1.2.3 --create",
    ]);
    expect(lines[at + 4]).toStartWith("  3. ");
    // Neither shape prints the old by-hand instruction (AC4).
    for (const githubRelease of [args.githubRelease, notCut])
      expect(postLatestChecklist({ ...args, githubRelease }).join("\n")).not.toContain("gh release create");
  });

  // "The runbook item it cites must match": the item exists where the header says, and carries each
  // of the five steps the script prints, by the same names. The item is found by its number at
  // column 0 inside section 3, so an item that moves or is renumbered fails here.
  test("the runbook item it cites carries the same five steps", () => {
    const runbook = readFileSync(join(import.meta.dir, "..", "docs", "runbooks", "release-publishing.md"), "utf8");
    const cited = /section (\d+), item (\d+)$/.exec(POST_LATEST_RUNBOOK_ITEM);
    expect(cited).not.toBeNull();
    const [, sectionNo, itemNo] = cited as RegExpExecArray;
    const section = runbook.slice(
      runbook.indexOf(`### ${sectionNo}. `),
      runbook.indexOf(`### ${Number(sectionNo) + 1}. `),
    );
    const start = section.search(new RegExp(`^${itemNo}\\. `, "m"));
    expect(start).toBeGreaterThan(-1);
    const rest = section.slice(start + 1);
    const next = rest.search(/^\d+\. /m);
    const item = next === -1 ? rest : rest.slice(0, next);
    expect(item).toContain("the post-latest checklist");
    const printed = postLatestChecklist(args).join("\n");
    for (const step of [
      "README read-back",
      "NOT CONFIRMED",
      "GitHub Release",
      "scripts/github-release.mjs --version",
      "quest-cli",
      "opum-e2e",
      "LCLI-469 marketplace handshake",
      "opum-marketplace",
      "skills/",
      "lore schema export",
      "docs/reference/lore-cli-release-truth.md",
      "provenance",
    ]) {
      const inChecklist =
        printed.includes(step) ||
        postLatestChecklist({
          ...args,
          readback: { state: READBACK_NOT_CONFIRMED, verdict: "" },
          githubRelease: notCut,
        })
          .join("\n")
          .includes(step);
      expect({ step, inChecklist }).toEqual({ step, inChecklist: true });
      expect({ step, inRunbook: item.includes(step) }).toEqual({ step, inRunbook: true });
    }
  });
});

describe("scripts/promote-latest.mjs: the staging precondition, the record, and rollback", () => {
  test("refuses unless ALL seven are staged: the platforms at X, the launcher at X-rc.N", async () => {
    for (const [name, rc, reason] of [
      ["@opum-ai/context-win32-x64", "5.6.6", `@opum-ai/context-win32-x64: release-candidate is "5.6.6", not ${V}`],
      [LAUNCHER, V, `${LAUNCHER}: release-candidate is "${V}", not ${RC}`],
      [LAUNCHER, `${V}-rc.1`, `${LAUNCHER}: release-candidate is "${V}-rc.1", not ${RC}`],
    ] as const) {
      const h = harness();
      const w = world({ tags: { [name]: { "release-candidate": rc } } });
      try {
        expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
        expect(h.err.join("\n")).toContain(`${reason}; stage it with scripts/publish-release.sh first`);
        expectRefusedBeforeAnyWrite(h, w);
      } finally {
        h.cleanup();
      }
    }
  });

  test("refuses to build a fresh record when latest already reads the version (a lost record)", async () => {
    const h = harness();
    const w = world({ tags: { [LAUNCHER]: { latest: V } } });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(h.err.join("\n")).toContain(
        "latest already reads 5.6.7; a new record would store that as the prior value",
      );
      expect(w.writes).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a partial failure restores every tag this run moved, and says to retry at the SAME version", async () => {
    const h = harness();
    const w = world({ failAdd: "@opum-ai/context-linux-arm64" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(w.writes).toEqual([
        `dist-tag add @opum-ai/context-darwin-arm64@${V} latest`,
        `dist-tag add @opum-ai/context-darwin-x64@${V} latest`,
        `dist-tag add @opum-ai/context-linux-arm64@${V} latest`,
        `dist-tag add @opum-ai/context-darwin-arm64@${PRIOR} latest`,
        `dist-tag add @opum-ai/context-darwin-x64@${PRIOR} latest`,
        // S2: the failed package is restored too; idempotent when its write did not land.
        `dist-tag add @opum-ai/context-linux-arm64@${PRIOR} latest`,
      ]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(h.err.join("\n")).toContain("PROMOTION FAILED at @opum-ai/context-linux-arm64");
      expect(h.err.join("\n")).toContain("never skip to a different number (Article 3 clause 5)");
    } finally {
      h.cleanup();
    }
  });

  test("a failed launcher PUBLISH restores all six platforms AND the launcher's latest, by dist-tag", async () => {
    const h = harness();
    const w = world({ failPublishAfterApply: true });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(w.writes).toEqual([
        ...platformMoves(V),
        publishLine(w),
        ...platformMoves(PRIOR),
        `dist-tag add ${LAUNCHER}@${PRIOR} latest`,
      ]);
      // The publish landed before the client heard back; the launcher's latest is put back all the same.
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(h.err.join("\n")).toContain(`PROMOTION FAILED at ${LAUNCHER}`);
    } finally {
      h.cleanup();
    }
  });

  test("--rollback restores all seven by dist-tag, the launcher's included, needs no Release run, and is NOT gated on either receipt", async () => {
    const h = harness();
    const promoted = world();
    try {
      expect(await h.go(["--record", h.record, "--promote"], promoted)).toBe(0);
      const w = world({
        receipt: undefined,
        pass1: undefined,
        tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }])),
      });
      expect(await h.go(["--rollback", h.record], w)).toBe(0);
      expect(w.writes).toEqual(RELEASE_PACKAGES.map((name) => `dist-tag add ${name}@${PRIOR} latest`));
      expect(w.writes.at(-1)).toBe(`dist-tag add ${LAUNCHER}@${PRIOR} latest`);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(w.calls.some((c) => c.join(" ").includes("receipts/"))).toBe(false);
      expect(w.calls.some((c) => c[0] === "gh")).toBe(false);
      // Nothing is ever unpublished: no npm unpublish, and no publish, on the rollback path.
      expect(w.calls.some((c) => c[0] === "npm" && (c[1] === "unpublish" || c[1] === "publish"))).toBe(false);
      expect(h.text()).toContain("Nothing was unpublished.");
      expect(w.unpinned).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a rerun reuses the first run's record: prior values are never re-read after a partial move", async () => {
    const h = harness();
    try {
      expect(await h.go(["--record", h.record, "--promote"], world({ failPublish: true }))).toBe(1);
      const first = h.readRecord();
      // Simulate a crash that left two moved: a fresh read would record V as their "prior".
      const w = world({
        tags: { "@opum-ai/context-darwin-arm64": { latest: V }, "@opum-ai/context-darwin-x64": { latest: V } },
      });
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(h.readRecord()).toEqual(first);
      expect(h.text()).toContain("prior values are NOT re-read");
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(V);
    } finally {
      h.cleanup();
    }
  });

  // Review F1: the invariant above only matters when the SECOND run rolls back, which the test above
  // never makes happen. Here it does: a rollback from a record rebuilt off the registry would put
  // the already-moved packages "back" to the new version.
  test("a rerun that ALSO fails rolls back to the FIRST run's priors, not to what the registry read then", async () => {
    const h = harness();
    try {
      expect(await h.go(["--record", h.record, "--promote"], world({ failPublish: true }))).toBe(1);
      const first = h.readRecord();
      // A crash left the first two platforms moved; this rerun then fails at the publish again.
      const moved = { latest: V };
      const w = world({
        failPublish: true,
        tags: { "@opum-ai/context-darwin-arm64": moved, "@opum-ai/context-darwin-x64": moved },
      });
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(h.readRecord()).toEqual(first);
      for (const [i, name] of RELEASE_PACKAGES.entries())
        expect([name, w.tags[name]?.latest ?? null]).toEqual([name, first.packages[i]?.priorLatest ?? null]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
    } finally {
      h.cleanup();
    }
  });

  test("a record for another release is refused, not reused", async () => {
    const h = harness();
    try {
      writeFileSync(h.record, JSON.stringify({ kind: RECORD_KIND, version: "1.0.0", packages: [] }));
      expect(await h.go(["--record", h.record, "--promote"], world())).toBe(1);
      expect(h.err.join("\n")).toContain('record is for "1.0.0", the release is 5.6.7');
    } finally {
      h.cleanup();
    }
  });

  // LCLI-641: a zero-byte record reads as "", which is falsy, so the record guard used to treat it
  // as a fresh run and then died at the exclusive write with an uncaught EEXIST (exit 2). The two
  // states have OPPOSITE remedies and this holds them apart: present-but-empty is refused, absent is
  // the unchanged fresh path.
  test("an empty record file is refused on both modes, while a missing record still takes the fresh path", async () => {
    // Present but empty: exit 1, naming the path and the empty state, before anything is written.
    // Zero-byte and whitespace-only are both "no record", and both refused on --promote and --dry-run.
    for (const [bytes, mode] of [
      ["", "--promote"],
      ["", "--dry-run"],
      ["\n", "--promote"],
    ] as const) {
      const h = harness();
      const w = world();
      try {
        writeFileSync(h.record, bytes);
        expect(await h.go(["--record", h.record, mode], w)).toBe(1);
        expect(h.err.join("\n")).toContain(h.record);
        expect(h.err.join("\n")).toContain("exists but is EMPTY");
        expect(w.writes).toEqual([]);
        // The refusal names a real on-disk state and leaves it in place: it neither deletes nor
        // rewrites the empty file (deleting it is the deliberate act that means "start fresh").
        expect(existsSync(h.record)).toBe(true);
        expect(readFileSync(h.record, "utf8")).toBe(bytes);
      } finally {
        h.cleanup();
      }
    }
    // Absent: the fresh path is unchanged -- with no file, the run records every prior and promotes.
    const h = harness();
    const w = world();
    try {
      expect(existsSync(h.record)).toBe(false);
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(h.readRecord().version).toBe(V);
      expect(h.text()).toContain(`Recorded every prior latest to ${h.record} before moving anything.`);
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: arguments and credentials", () => {
  test("says --dry-run or --promote, exactly one; --record and --release-run are required", async () => {
    const h = harness();
    try {
      await expect(h.go(["--record", h.record], world())).rejects.toThrow("exactly one");
      await expect(h.go(["--record", h.record, "--dry-run", "--promote"], world())).rejects.toThrow("exactly one");
      await expect(h.go(["--promote"], world())).rejects.toThrow("--record <path> is required");
      await expect(h.go(["--record", h.record, "--promote", "--force"], world())).rejects.toThrow(
        "unknown argument: --force",
      );
      const bare = world();
      await expect(
        main(["--record", h.record, "--promote"], { run: bare.run, readPackageVersion: async () => V }),
      ).rejects.toThrow("--release-run <id> is required");
      expect(bare.calls).toEqual([]);
      await expect(h.go(["--record", h.record, "--promote", "--release-run", "v1"], world())).rejects.toThrow(
        '--release-run must be a numeric run id, got "v1"',
      );
      await expect(h.go(["--rollback", h.record, "--release-run", RUN], world())).rejects.toThrow("stands alone");
    } finally {
      h.cleanup();
    }
  });

  test("a token goes to a private npmrc, only its shape is printed, and a bad shape moves nothing", async () => {
    const token = `npm_${"z".repeat(36)}`;
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--promote"], w, { NPM_TOKEN: token })).toBe(0);
      expect(h.text()).toContain("length=40 prefix=npm_ internal_whitespace=no");
      expect(h.text()).not.toContain(token);
      // Every write, the launcher publish included, used the private npmrc.
      expect(w.envs.length).toBe(RELEASE_PACKAGES.length);
      expect(w.envs.every((e) => typeof e.npm_config_userconfig === "string")).toBe(true);
      expect(existsSync(w.envs[0]?.npm_config_userconfig as string)).toBe(false);
    } finally {
      h.cleanup();
    }
    const h2 = harness();
    const w2 = world();
    try {
      await expect(h2.go(["--record", h2.record, "--promote"], w2, { NPM_TOKEN: "not-a-token" })).rejects.toThrow(
        "does not look like an npm token",
      );
      expect(w2.writes).toEqual([]);
      expect(tokenShape("npm_x y")).toEqual({ length: 7, prefix: "npm_", whitespace: true });
    } finally {
      h2.cleanup();
    }
  });

  test("with no token it uses ~/.npmrc and passes --otp to each move and to the publish", async () => {
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--promote", "--otp", "123456"], w)).toBe(0);
      expect(w.writes[0]).toBe(`dist-tag add @opum-ai/context-darwin-arm64@${V} latest --otp 123456`);
      expect(w.writes.at(-1)).toBe(`${publishLine(w)} --otp 123456`);
    } finally {
      h.cleanup();
    }
  });

  test("downloadServedTarball reads npm 12's object answer and an older npm's array, and refuses anything else", async () => {
    const answer = (stdout: string) => async () => ({ stdout });
    const spec = `${LAUNCHER}@${RC}`;
    expect(
      await downloadServedTarball(spec, "/d", { run: answer(JSON.stringify({ [LAUNCHER]: { filename: RC_FILE } })) }),
    ).toBe(join("/d", RC_FILE));
    expect(await downloadServedTarball(spec, "/d", { run: answer(JSON.stringify([{ filename: RC_FILE }])) })).toBe(
      join("/d", RC_FILE),
    );
    for (const bad of [
      JSON.stringify({}),
      JSON.stringify([{ filename: RC_FILE }, { filename: X_FILE }]),
      JSON.stringify([{ filename: `../${RC_FILE}` }]),
      JSON.stringify([{}]),
    ])
      await expect(downloadServedTarball(spec, "/d", { run: answer(bad) })).rejects.toThrow(
        "reported no archive filename",
      );
  });

  test("launcherPublishArgs: the file, --tag latest, and nothing that stages", () => {
    expect(launcherPublishArgs("/a/opum-ai-context-1.2.3.tgz")).toEqual([
      "publish",
      "/a/opum-ai-context-1.2.3.tgz",
      "--tag",
      "latest",
      ...PINS,
    ]);
    expect(launcherPublishArgs("/a/x.tgz", { otp: "1" })).toEqual([
      "publish",
      "/a/x.tgz",
      "--tag",
      "latest",
      ...PINS,
      "--otp",
      "1",
    ]);
    expect(distTagAddArgs("@opum-ai/context", "1.2.3", "latest")).toEqual([
      "dist-tag",
      "add",
      "@opum-ai/context@1.2.3",
      "latest",
      ...PINS,
    ]);
  });
});

describe("scripts/promote-latest.mjs: units", () => {
  test("checkReleaseRun: release.yml, the peeled commit, success, and the run asked for", () => {
    const good = {
      id: 7,
      path: ".github/workflows/release.yml",
      head_sha: COMMIT,
      conclusion: "success",
      event: "workflow_dispatch",
      head_repository: { full_name: "opum-ai/opum-context" },
    };
    expect(checkReleaseRun(good, { runId: "7", commit: COMMIT })).toEqual([]);
    expect(checkReleaseRun({ ...good, id: 8 }, { runId: "7", commit: COMMIT })).toEqual([
      "the API answered for run 8, not 7",
    ]);
    // Review F8: dispatched, and built from this repository -- never a fork's head.
    expect(checkReleaseRun({ ...good, event: "pull_request" }, { runId: "7", commit: COMMIT })).toEqual([
      'run 7 was triggered by "pull_request", not "workflow_dispatch"',
    ]);
    expect(
      checkReleaseRun({ ...good, head_repository: { full_name: "someone/lore-cli" } }, { runId: "7", commit: COMMIT }),
    ).toEqual([`run 7 built "someone/lore-cli"'s code, not opum-ai/opum-context's`]);
    expect(checkReleaseRun({ ...good, head_repository: undefined }, { runId: "7", commit: COMMIT })).toEqual([
      "run 7 built null's code, not opum-ai/opum-context's",
    ]);
    expect(checkReleaseRun(null, { runId: "7", commit: COMMIT })).toEqual(["run 7 did not read as a workflow run"]);
  });

  test("publishFinalLauncher: step 6 first; a failed recheck neither publishes nor tags", async () => {
    const calls: string[] = [];
    const final = { filename: X_FILE, path: `/art/${X_FILE}`, sha256: "s", integrity: "sha512-final" };
    const go = (
      recheck: { ok: boolean; problems: string[] },
      probe: { state: "absent" } | { state: "present"; integrity: string | null },
    ) =>
      publishFinalLauncher({
        version: V,
        final,
        recheck: async () => {
          calls.push("recheck");
          return recheck;
        },
        publish: async (tarball) => {
          calls.push(`publish ${tarball}`);
        },
        setTag: async (name, version, tag) => {
          calls.push(`tag ${name}@${version} ${tag}`);
        },
        probe: async () => probe,
      });
    expect(await go({ ok: true, problems: [] }, { state: "absent" })).toBe(`published from ${X_FILE}`);
    expect(calls).toEqual(["recheck", `publish /art/${X_FILE}`]);
    calls.length = 0;
    await expect(go({ ok: false, problems: ["npm serves another rc"] }, { state: "absent" })).rejects.toThrow(
      "npm serves another rc",
    );
    expect(calls).toEqual(["recheck"]);
    calls.length = 0;
    await expect(go({ ok: true, problems: [] }, { state: "present", integrity: null })).rejects.toThrow(
      "could not be read; re-run the promotion at the same version",
    );
    expect(calls).toEqual(["recheck"]);
  });

  test("publishFinalLauncher: X already on npm as OTHER bytes at publish time throws, and neither tags nor publishes (review F3)", async () => {
    const calls: string[] = [];
    const final = { filename: X_FILE, path: `/art/${X_FILE}`, sha256: "s", integrity: "sha512-final" };
    await expect(
      publishFinalLauncher({
        version: V,
        final,
        recheck: async () => {
          calls.push("recheck");
          return { ok: true, problems: [] };
        },
        publish: async (tarball) => {
          calls.push(`publish ${tarball}`);
        },
        setTag: async (name, version, tag) => {
          calls.push(`tag ${name}@${version} ${tag}`);
        },
        probe: async () => ({ state: "present", integrity: "sha512-someone-else" }),
      }),
    ).rejects.toThrow(
      `${LAUNCHER}@${V} is already on the registry as sha512-someone-else, not the artifact's sha512-final; this needs a new version, not a rerun`,
    );
    expect(calls).toEqual(["recheck"]);
  });

  test("verifyFinalLauncher: lag is retried, a different integrity fails at once", async () => {
    const final = { filename: X_FILE, path: "/x", sha256: "s", integrity: "sha512-final" };
    let reads = 0;
    const lagging = await verifyFinalLauncher({
      version: V,
      final,
      attempts: 3,
      sleep: async () => {},
      probe: async () => {
        reads++;
        return reads < 3 ? { state: "absent" } : { state: "present", integrity: "sha512-final" };
      },
    });
    expect(lagging).toEqual({ ok: true, attempts: 3, problems: [] });
    reads = 0;
    const other = await verifyFinalLauncher({
      version: V,
      final,
      attempts: 3,
      sleep: async () => {},
      probe: async () => {
        reads++;
        return { state: "present", integrity: "sha512-other" };
      },
    });
    expect(reads).toBe(1);
    expect(other.ok).toBe(false);
  });

  test("checkServedLauncher: an X that differs from the SERVED rc beyond the version refuses, even when the digests hold", async () => {
    const dir = mkdtempSync(resolve(tmpdir(), "lore-served-"));
    try {
      const rcBytes = launcher(RC);
      const xBytes = launcher(V, "a banner\n");
      writeFileSync(join(dir, "x.tgz"), xBytes);
      const result = await checkServedLauncher({
        version: V,
        launcherVersion: RC,
        rc: { filename: RC_FILE, path: "/unused", sha256: sha256(rcBytes), integrity: "" },
        final: { filename: X_FILE, path: join(dir, "x.tgz"), sha256: sha256(xBytes), integrity: "" },
        finalSha256: sha256(xBytes),
        download: async (_spec, into) => {
          writeFileSync(join(into, RC_FILE), rcBytes);
          return join(into, RC_FILE);
        },
      });
      expect(result.ok).toBe(false);
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain(
        `the served ${RC} and ${X_FILE} differ beyond the version string: package/README.md`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/promote-latest.mjs as a command", () => {
  const describePosix = process.platform === "win32" ? describe.skip : describe;
  describePosix("with stubs on PATH", () => {
    test("the entrypoint wires the real runner: an unreadable tag refuses with exit 1 and moves nothing", () => {
      const dir = mkdtempSync(resolve(tmpdir(), "lore-promote-cli-"));
      try {
        const bin = join(dir, "bin");
        const log = join(dir, "npm.log");
        Bun.spawnSync({ cmd: ["mkdir", "-p", bin] });
        writeFileSync(
          join(bin, "npm"),
          `#!/usr/bin/env bash\necho "$*" >> "${log}"\ncase "$*" in *dist-tag\\ add*) exit 0 ;; *dist-tags*) echo '{"latest":"${PRIOR}","release-candidate":"${V}"}' ;; *) echo '{}' ;; esac\n`,
        );
        writeFileSync(join(bin, "gh"), "#!/usr/bin/env bash\necho 'gh: Not Found (HTTP 404)' >&2\nexit 1\n");
        writeFileSync(join(bin, "security"), "#!/usr/bin/env bash\nexit 44\n");
        Bun.spawnSync({ cmd: ["chmod", "+x", join(bin, "npm"), join(bin, "gh"), join(bin, "security")] });
        const r = Bun.spawnSync({
          cmd: [
            "node",
            join(import.meta.dir, "..", "scripts", "promote-latest.mjs"),
            "--record",
            join(dir, "rec.json"),
            "--promote",
            "--version",
            V,
            "--release-run",
            RUN,
            "--without-alias",
          ],
          env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, NPM_TOKEN: "" },
        });
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain("gh: Not Found (HTTP 404)");
        expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("dist-tag add");
        expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("publish");
        expect(existsSync(join(dir, "rec.json"))).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("with no arguments it exits 2 and names what it needs", () => {
      const r = Bun.spawnSync({ cmd: ["node", join(import.meta.dir, "..", "scripts", "promote-latest.mjs")] });
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("--record <path> is required");
    });
  });
});

// ── LCLI-613 adversarial review: S1-S4 and N4 ───────────────────────────────────────────────────
describe("scripts/promote-latest.mjs: --rollback moves latest only to what the record legitimately saw (review S1)", () => {
  function recordFile(h: ReturnType<typeof harness>, mutate: (r: PromotionRecord) => void = () => {}) {
    const record: PromotionRecord = {
      schemaVersion: 1,
      kind: RECORD_KIND,
      version: V,
      recordedAt: "2026-09-27T00:00:00.000Z",
      packages: RELEASE_PACKAGES.map((name) => ({ name, priorLatest: PRIOR })),
    };
    mutate(record);
    writeFileSync(h.record, JSON.stringify(record));
  }
  const promotedTags = () => Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }]));

  for (const [label, prior, reason] of [
    ["a dist-tag NAME", "release-candidate", 'recorded prior latest "release-candidate" is not a plain X.Y.Z'],
    ["a v-prefixed tag", `v${PRIOR}`, `recorded prior latest "v${PRIOR}" is not a plain X.Y.Z`],
    // quest-cli's grammar (QCLI-390): no prerelease, so a staged candidate cannot be "restored" to.
    ["a PRERELEASE", `${PRIOR}-rc.1`, `recorded prior latest "${PRIOR}-rc.1" is not a plain X.Y.Z`],
    ["the release itself", V, "is the release itself"],
  ] as const) {
    test(`a hand-written record whose prior is ${label} is refused, and nothing moves`, async () => {
      const h = harness();
      const w = world({ receipt: undefined, tags: promotedTags() });
      try {
        recordFile(h, (r) => {
          (r.packages[3] as { priorLatest: string }).priorLatest = prior;
        });
        expect(await h.go(["--rollback", h.record], w)).toBe(1);
        expect(h.err.join("\n")).toContain(reason);
        expect(w.writes).toEqual([]);
      } finally {
        h.cleanup();
      }
    });
  }

  test("an OLD release's record, rolled back after a later promotion, refuses instead of downgrading", async () => {
    const h = harness();
    const w = world({
      receipt: undefined,
      tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: "5.6.8" }])),
    });
    try {
      recordFile(h);
      expect(await h.go(["--rollback", h.record], w)).toBe(1);
      expect(h.err.join("\n")).toContain(
        `@opum-ai/context-darwin-arm64: latest reads "5.6.8", neither this record's release ${V} nor its recorded prior ${PRIOR}`,
      );
      expect(w.writes).toEqual([]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe("5.6.8");
    } finally {
      h.cleanup();
    }
  });

  test("ONE package moved on is enough to refuse the whole rollback", async () => {
    const h = harness();
    const tags = { ...promotedTags(), "@opum-ai/context": { latest: "5.6.8" } };
    const w = world({ receipt: undefined, tags });
    try {
      recordFile(h);
      expect(await h.go(["--rollback", h.record], w)).toBe(1);
      expect(w.writes).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a rerun after a PARTIAL rollback is allowed: each package reads the release or its prior", async () => {
    const h = harness();
    const tags = { ...promotedTags(), "@opum-ai/context-darwin-arm64": { latest: PRIOR } };
    const w = world({ receipt: undefined, tags });
    try {
      recordFile(h);
      expect(await h.go(["--rollback", h.record], w)).toBe(0);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
    } finally {
      h.cleanup();
    }
  });

  test("checkRollbackState refuses an unreadable tag set rather than assuming it", async () => {
    const record = {
      schemaVersion: 1 as const,
      kind: RECORD_KIND,
      version: V,
      recordedAt: "x",
      packages: [{ name: "@opum-ai/context", priorLatest: PRIOR }],
    };
    const state = await checkRollbackState({
      record,
      readTags: async () => {
        throw new Error("E503");
      },
    });
    expect(state.ok).toBe(false);
    expect(state.problems).toEqual(["@opum-ai/context: dist-tags unreadable (E503)"]);
  });

  test("the prior-value grammar is quest-cli's, exactly (QCLI-390): plain X.Y.Z only", () => {
    expect(RELEASE_VERSION.source).toBe("^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$");
    for (const good of ["0.11.0", "1.0.0", "10.20.30"])
      expect([good, RELEASE_VERSION.test(good)]).toEqual([good, true]);
    for (const bad of ["v0.11.0", "0.11", "01.0.0", "0.11.0-rc.1", "0.11.0+b", "latest", "release-candidate", ""])
      expect([bad, RELEASE_VERSION.test(bad)]).toEqual([bad, false]);
    // --version (N4) takes full semver, prereleases included; that is a different field.
    expect(SEMVER.test("1.0.0-rc.1+build.5")).toBe(true);
    expect(SEMVER.test("v1.0.0")).toBe(false);
    const record = { kind: RECORD_KIND, version: V, packages: [{ name: "@opum-ai/context", priorLatest: V }] };
    expect(validateRecord(record, { packages: ["@opum-ai/context"] }).problems).toEqual([
      `@opum-ai/context: recorded prior latest is the release itself (${V}); rolling back to it restores nothing`,
    ]);
  });

  test("every dist-tag read --rollback makes is ANONYMOUS, against the public registry", async () => {
    const h = harness();
    const w = world({ receipt: undefined, tags: promotedTags() });
    try {
      recordFile(h);
      expect(await h.go(["--rollback", h.record], w)).toBe(0);
      const reads = w.calls.filter((c) => c[0] === "npm" && c[1] === "view");
      expect(reads.length).toBe(2 * RELEASE_PACKAGES.length); // the state check, then the verify
      for (const c of reads) expect(c.slice(1)).toEqual(distTagReadArgs(c[2] as string));
      for (const pin of PINS) expect(distTagReadArgs("x")).toContain(pin);
      expect(distTagReadArgs("x").some((a) => a.startsWith("--userconfig="))).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: the failed package is restored too (review S2)", () => {
  test("a write the registry APPLIED before the client failed is still put back, so no package stays moved", async () => {
    const h = harness();
    const w = world({ failAfterApply: "@opum-ai/context-linux-arm64" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(PRIOR);
      expect(w.writes).toContain(`dist-tag add @opum-ai/context-linux-arm64@${PRIOR} latest`);
      expect(h.err.join("\n")).toContain(
        "and @opum-ai/context-linux-arm64 itself (its write may have landed), were restored",
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: rollback() keeps going past a failed restore (review S3)", () => {
  test("unit: a failing restore in the MIDDLE is reported, and every package after it is still attempted", async () => {
    const record: PromotionRecord = {
      schemaVersion: 1,
      kind: RECORD_KIND,
      version: V,
      recordedAt: "x",
      packages: RELEASE_PACKAGES.map((name) => ({ name, priorLatest: PRIOR })),
    };
    const attempted: string[] = [];
    const outcome = await rollback({
      record,
      setTag: async (name) => {
        attempted.push(name);
        if (name === "@opum-ai/context-linux-x64") throw new Error("ETIMEDOUT");
      },
    });
    expect(attempted).toEqual([...RELEASE_PACKAGES]);
    expect(outcome).toEqual({ ok: false, failed: ["@opum-ai/context-linux-x64"] });
  });

  test("command: --rollback with one restore failing restores the other six and exits 1 naming it", async () => {
    const h = harness();
    try {
      expect(await h.go(["--record", h.record, "--promote"], world())).toBe(0);
      const w = world({
        receipt: undefined,
        failRestore: "@opum-ai/context-linux-x64",
        tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }])),
      });
      expect(await h.go(["--rollback", h.record], w)).toBe(1);
      for (const name of RELEASE_PACKAGES)
        expect([name, w.tags[name]?.latest]).toEqual([name, name === "@opum-ai/context-linux-x64" ? V : PRIOR]);
      expect(h.err.join("\n")).toContain(
        "NOT restored: @opum-ai/context-linux-x64. Re-run --rollback; it is idempotent.",
      );
    } finally {
      h.cleanup();
    }
  });
});

describe("scripts/promote-latest.mjs: quest first, read not remembered (review S4)", () => {
  for (const mode of ["--promote", "--dry-run"] as const) {
    test(`${mode}: refuses while @opum-ai/quest's latest is not the version, before any record or move`, async () => {
      const h = harness();
      const w = world({ questLatest: PRIOR });
      try {
        expect(await h.go(["--record", h.record, mode], w)).toBe(1);
        expect(h.err.join("\n")).toContain(
          `Refusing to promote ${V}: @opum-ai/quest's latest is "${PRIOR}", not ${V}. Article 3 clause 5 moves quest's latest first`,
        );
        expectRefusedBeforeAnyWrite(h, w);
        expect(w.calls).toContainEqual(["npm", ...distTagReadArgs("@opum-ai/quest")]);
        // Quest first is checked before step 6's registry download.
        expect(w.calls.some((c) => c[1] === "pack")).toBe(false);
      } finally {
        h.cleanup();
      }
    });
  }

  test("an unreadable quest tag set refuses rather than assuming quest moved", async () => {
    const h = harness();
    const w = world({ questLatest: null });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(1);
      expect(h.err.join("\n")).toContain("@opum-ai/quest's latest is null (E503 registry unreachable)");
      expect(w.writes).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("with quest already at the version, the success path says so", async () => {
    const h = harness();
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], world())).toBe(0);
      expect(h.text()).toContain(`@opum-ai/quest latest reads ${V}: quest has moved first (Article 3 clause 5).`);
    } finally {
      h.cleanup();
    }
  });
});

// LCLI-626 review 1. The read-back runs after every latest move and the X publish, so a window it
// would refuse must be refused before step 1 -- or `30m --promote` completes a promotion, then reads
// back nothing and reports NOT CONFIRMED as though propagation were the question.
describe("scripts/promote-latest.mjs: REGISTRY_WINDOW_SECONDS is refused before anything is read (LCLI-626 review 1)", () => {
  for (const mode of ["--promote", "--dry-run"]) {
    for (const bad of ["30m", "abc", "08", "1234567890", "abc\nA4 VERDICT: FAILED injected"]) {
      test(`${mode} with REGISTRY_WINDOW_SECONDS=${JSON.stringify(bad)}: refused, nothing read, moved, published or recorded`, async () => {
        const h = harness();
        const w = world();
        try {
          await expect(
            h.go(["--record", h.record, mode], w, { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: bad }),
          ).rejects.toThrow("is not a whole number of seconds");
          expect(w.calls).toEqual([]);
          expect(w.writes).toEqual([]);
          expect(existsSync(h.record)).toBe(false);
        } finally {
          h.cleanup();
        }
      });
    }
  }

  test("positive control: unset, empty and a valid window all reach the end of a dry run", async () => {
    for (const window of [undefined, "", "0", "1800", "999999999"]) {
      const h = harness();
      const w = world();
      try {
        expect(
          await h.go(["--record", h.record, "--dry-run"], w, { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: window }),
        ).toBe(0);
        expect(w.calls.length).toBeGreaterThan(0);
      } finally {
        h.cleanup();
      }
    }
  });

  test("--rollback runs no read-back, so it does not read the window", async () => {
    const h = harness();
    try {
      // Refused for its missing record, not for the window: the window check never ran.
      await expect(
        h.go(["--rollback", join(h.dir, "absent.json")], world(), { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: "30m" }),
      ).rejects.toThrow("ENOENT");
    } finally {
      h.cleanup();
    }
  });

  test("one grammar: readme-readback.sh's window_re is REGISTRY_WINDOW's source, byte for byte", () => {
    const script = readFileSync(README_READBACK_SCRIPT, "utf8");
    const literals = [...script.matchAll(/^window_re='([^']*)'$/gm)].map((m) => m[1]);
    expect(literals).toEqual([REGISTRY_WINDOW.source]);
  });
});

describe("scripts/promote-latest.mjs: --version is strict semver (review N4)", () => {
  for (const bad of [`v${V}`, "latest", "release-candidate", "5.6", "05.6.7"]) {
    test(`--version ${bad} is refused before anything is read`, async () => {
      const h = harness();
      const w = world();
      try {
        await expect(h.go(["--record", h.record, "--dry-run", "--version", bad], w)).rejects.toThrow(
          "is not a semver version",
        );
        expect(w.calls).toEqual([]);
      } finally {
        h.cleanup();
      }
    });
  }
});

// ── LCLI-622: the GitHub Release, an executed and refusing step ─────────────────────────────────
// Paired with quest-cli QCLI-398/QCLI-401. Pinned by the OBSERVED call order through main(), not by
// source layout: the preflight refuses before the record and every registry write, dry run and
// --promote alike; the cut comes after step 7's last read, after the private npmrc is gone, and
// before the README read-back; a failed cut is exit 3, never a rollback.
describe("scripts/promote-latest.mjs: the GitHub Release (LCLI-622)", () => {
  const releaseCalls = (w: World) => w.calls.filter((c) => c[0] === "gh" && c[1] === "release").map((c) => c[2]);
  const MODES = ["--promote", "--dry-run"] as const;

  for (const [label, changelog] of [
    ["no ## [X] section", CHANGELOG_FIXTURE.replace(`## [${V}] - 2026-09-28`, "## [5.6.8] - 2026-09-28")],
    ["an EMPTY ## [X] section", CHANGELOG_FIXTURE.replace(V_NOTES, "")],
    ["an unbracketed ## X heading", CHANGELOG_FIXTURE.replace(`## [${V}]`, `## ${V}`)],
  ] as const)
    for (const mode of MODES)
      test(`CHANGELOG.md with ${label} AT THE TAGGED COMMIT (${mode}): exit 1 before any write, no record, no gh release call (AC2)`, async () => {
        const h = harness();
        const w = world({ changelog });
        try {
          expect(await h.go(["--record", h.record, mode], w)).toBe(1);
          // The refusal names the source it read: the tagged commit, not this checkout (LCLI-639).
          expect(h.err.join("\n")).toContain(
            `Refusing to promote ${V}: opum-ai/opum-context@${COMMIT}:CHANGELOG.md has no non-empty "## [${V}]" section, and the v${V} GitHub Release is cut from those bytes`,
          );
          expect(h.err.join("\n")).toContain("Nothing has moved.");
          expectRefusedBeforeAnyWrite(h, w);
          expect(releaseCalls(w)).toEqual([]);
          // Positive control: it got as far as step 8 (the X probe), so this is the step-9 refusal.
          expect(w.calls.some((c) => c[0] === "npm" && c[1] === "view" && c[2] === `${LAUNCHER}@${V}`)).toBe(true);
        } finally {
          h.cleanup();
        }
      });

  for (const mode of MODES)
    test(`an unreadable CHANGELOG.md at the tagged commit (${mode}): exit 1 before any write`, async () => {
      const h = harness();
      const w = world({ changelog: "fail" });
      try {
        expect(await h.go(["--record", h.record, mode], w)).toBe(1);
        expect(h.err.join("\n")).toContain(
          `Refusing to promote ${V}: opum-ai/opum-context@${COMMIT}:CHANGELOG.md could not be read (HTTP 502: Bad gateway)`,
        );
        expectRefusedBeforeAnyWrite(h, w);
      } finally {
        h.cleanup();
      }
    });

  for (const [label, release, reason] of [
    ["gh cannot read the repository", "fail", "could not read release v5.6.7: error connecting to api.github.com"],
    ["an existing DRAFT v<X>", { body: V_NOTES, isDraft: true, isPrerelease: false }, "is a draft"],
    ["an existing PRERELEASE v<X>", { body: V_NOTES, isDraft: false, isPrerelease: true }, "is a prerelease"],
    [
      "an existing v<X> with OTHER notes",
      { body: "Hand-edited.", isDraft: false, isPrerelease: false },
      "its notes differ from the CHANGELOG section",
    ],
    ["unparseable gh output", "not json", "gh release view did not return its state"],
    ["an existing v<X> with no isDraft key", { body: V_NOTES, isPrerelease: false }, "is a draft"],
  ] as const)
    for (const mode of MODES)
      test(`${label} (${mode}): exit 1 before the record and any write; the view is the only release call`, async () => {
        const h = harness();
        const w = world({ release });
        try {
          expect(await h.go(["--record", h.record, mode], w)).toBe(1);
          expect(h.err.join("\n")).toContain(`Refusing to promote ${V}: the v${V} GitHub Release could not be cut`);
          expect(h.err.join("\n")).toContain(reason);
          expect(h.err.join("\n")).toContain("Nothing has moved.");
          expectRefusedBeforeAnyWrite(h, w);
          expect(releaseCalls(w)).toEqual(["view"]);
        } finally {
          h.cleanup();
        }
      });

  test("--dry-run: the view is the only release call, and it prints the release it would cut", async () => {
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
      expect(releaseCalls(w)).toEqual(["view"]);
      const planned = `would create release v${V} "Opum Context ${V}" (${Buffer.byteLength(V_NOTES)} bytes of notes), marked latest`;
      expect(h.out).toContain(`GitHub Release (checked, read-only): ${planned}.`);
      expect(h.out).toContain(
        `  would    cut the GitHub Release after step 7, once the private npmrc is removed: ${planned}`,
      );
      expect(w.writes).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("--promote: the preflight view precedes the record and every write; the create follows step 7 and precedes the read-back", async () => {
    const h = harness();
    const token = `npm_${"z".repeat(36)}`;
    const seen: { recordAtFirstWrite: boolean | null; npmrcAtFirstWrite: boolean | null } = {
      recordAtFirstWrite: null,
      npmrcAtFirstWrite: null,
    };
    const w: World = world({
      onAdd: () => {
        seen.recordAtFirstWrite ??= existsSync(h.record);
      },
    });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w, { NPM_TOKEN: token })).toBe(0);
      const at = (predicate: (c: string[]) => boolean) => w.calls.findIndex(predicate);
      const lastAt = (predicate: (c: string[]) => boolean) => w.calls.findLastIndex(predicate);
      const view = at((c) => c[0] === "gh" && c[1] === "release" && c[2] === "view");
      const create = at((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create");
      const firstWrite = at((c) => c[0] === "npm" && (c[1] === "dist-tag" || c[1] === "publish"));
      const lastWrite = lastAt((c) => c[0] === "npm" && (c[1] === "dist-tag" || c[1] === "publish"));
      // Step 7's reads: every latest re-read, and verifyFinalLauncher's read of X's integrity.
      const lastStep7Read = lastAt((c) => c[0] === "npm" && c[1] === "view");
      const readback = at((c) => c[0] === "bash");
      // Two views: the preflight's, before any write, and the cut's own re-read, just before the create.
      expect(releaseCalls(w)).toEqual(["view", "view", "create"]);
      expect(view).toBeGreaterThan(-1);
      expect(view).toBeLessThan(firstWrite);
      expect(lastAt((c) => c[0] === "gh" && c[1] === "release" && c[2] === "view")).toBe(create - 1);
      expect(seen.recordAtFirstWrite).toBe(true);
      expect(create).toBeGreaterThan(lastWrite);
      expect(create).toBeGreaterThan(lastStep7Read);
      expect(w.calls[lastStep7Read]?.slice(0, 3)).toEqual(["npm", "view", `${LAUNCHER}@${V}`]);
      expect(create).toBeLessThan(readback);
      // The npm credential was on disk for the writes (positive control) and gone before gh ran.
      expect(w.envs.length).toBe(RELEASE_PACKAGES.length);
      expect(w.envs.every((e) => typeof e.npm_config_userconfig === "string")).toBe(true);
      expect(w.state.npmrcAtReleaseWrite).toBe(false);
      // The created release's shape: the CHANGELOG section as its notes, "Opum Context X", latest.
      const argv = w.calls[create] as string[];
      expect(argv.slice(1)).toEqual([
        "release",
        "create",
        `v${V}`,
        "-R",
        "github.com/opum-ai/opum-context",
        "--verify-tag",
        "--title",
        `Opum Context ${V}`,
        "--notes-file",
        argv[argv.indexOf("--notes-file") + 1] as string,
        "--latest=true",
      ]);
      expect(w.state.releaseNotes).toBe(`${V_NOTES}\n`);
      expect(h.out).toContain(`\nGitHub Release: created release v${V} "Opum Context ${V}", marked latest.`);
    } finally {
      h.cleanup();
    }
  });

  test("an existing, published v<X> with the same notes (CRLF as GitHub may store it) is marked latest, never recreated", async () => {
    const h = harness();
    const w = world({
      release: { body: `${V_NOTES.replace(/\n/g, "\r\n")}\r\n`, isDraft: false, isPrerelease: false },
    });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(0);
      expect(releaseCalls(w)).toEqual(["view", "view", "edit"]);
      expect(w.calls.find((c) => c[1] === "release" && c[2] === "edit")).toEqual([
        "gh",
        "release",
        "edit",
        `v${V}`,
        "-R",
        "github.com/opum-ai/opum-context",
        "--latest",
      ]);
      expect(h.out).toContain(`         release v${V} already existed; marked latest`);
    } finally {
      h.cleanup();
    }
  });

  test("a failed cut: exit 3, do NOT roll back, the repair command, and the README read-back still runs", async () => {
    const h = harness();
    const w = world({ failReleaseWrite: "HTTP 403: Resource not accessible by integration\nmore" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(README_READBACK_EXIT);
      // Exactly the promotion's writes: no rollback, latest stays moved.
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
      for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(V);
      expect(w.readbacks).toHaveLength(1);
      const errText = h.err.join("\n");
      expect(errText).toContain(
        `!!! THE GITHUB RELEASE FOR v${V} WAS NOT CUT. THIS PROMOTION IS COMPLETE AND VERIFIED. !!!`,
      );
      expect(errText).toContain(`  could not create release v${V}: HTTP 403: Resource not accessible by integration`);
      expect(errText).toContain("do NOT roll back for this");
      expect(errText).toContain(`    node scripts/github-release.mjs --version ${V} --create`);
      expect(errText).toContain(
        `Exit 3: the promotion is complete and verified, but the v${V} GitHub Release was NOT cut (see above, and checklist item 2). Do NOT roll back.`,
      );
      expect(errText).not.toContain(`--rollback ${h.record}`);
      // The read-back passed, and the checklist says so beside the release's NOT CUT.
      expect(h.out).toContain("  1. README read-back: PASSED. It ran automatically; its verdict:");
      expect(h.out).toContain(
        `  2. GitHub Release for v${V}: NOT CUT (see above; do NOT roll back). It ran automatically, from CHANGELOG.md's [${V}] section at the commit v${V} peels to; its outcome:`,
      );
      expect(h.out).toContain(`         node scripts/github-release.mjs --version ${V} --create`);
    } finally {
      h.cleanup();
    }
  });

  test("a failed cut AND a read-back that did not pass: one exit 3, both said", async () => {
    const h = harness();
    const w = world({ failReleaseWrite: "HTTP 502", readback: "empty-listed" });
    try {
      expect(await h.go(["--record", h.record, "--promote"], w)).toBe(README_READBACK_EXIT);
      const errText = h.err.join("\n");
      expect(errText).toContain(`!!! THE GITHUB RELEASE FOR v${V} WAS NOT CUT.`);
      expect(errText).toContain("!!! THE README READ-BACK DID NOT PASS.");
      expect(h.out.join("\n")).toContain(`2. GitHub Release for v${V}: NOT CUT`);
      expect(w.writes).toEqual([...platformMoves(V), publishLine(w)]);
    } finally {
      h.cleanup();
    }
  });

  test("--rollback makes no gh release call after a promotion that cut one", async () => {
    const h = harness();
    try {
      const promoted = world();
      expect(await h.go(["--record", h.record, "--promote"], promoted)).toBe(0);
      expect(releaseCalls(promoted)).toEqual(["view", "view", "create"]);
      const w = world({
        receipt: undefined,
        pass1: undefined,
        // LCLI-639: "--rollback makes no gh release call" is a stronger claim now that the notes
        // read is a gh call too -- a rollback that read the CHANGELOG would answer no such call.
        changelog: "fail",
        tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }])),
      });
      expect(await h.go(["--rollback", h.record], w)).toBe(0);
      expect(releaseCalls(w)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});

// ── DEC-204 (a4): a failed Release run is promotable ONLY under the Windows-probe excuse ─────────
// opum-doc ruling, LCLI-744. Everything reads through the injected runner; no network. The accepted
// case is the 0.14.1 dry run's own shape, and each refusal is one condition of the four broken alone.
describe("scripts/promote-latest.mjs: the Windows-probe excuse for a failed run (DEC-204 (a4), LCLI-744)", () => {
  const jobReads = (w: World) =>
    w.calls.filter((c) => c[0] === "gh" && c[1] === "api" && c.some((a) => a.includes("/jobs")));

  for (const mode of ["--dry-run", "--promote"] as const)
    test(`the 0.14.1 dry run's shape is ACCEPTED (${mode}): exit 0, one line naming the excused jobs and DEC-204 (a4)`, async () => {
      const h = harness();
      const w = world(excusedWorld());
      try {
        expect(await h.go(["--record", h.record, mode], w)).toBe(0);
        const line = h.out.find((l) => l.includes("DEC-204 (a4)")) ?? "";
        expect(line).toContain(`Run ${RUN} concluded "failure" and is accepted under DEC-204 (a4)`);
        expect(line).toContain(JSON.stringify(probeJobName("win32-x64")));
        expect(line).toContain(JSON.stringify(probeJobName("win32-arm64")));
        // Positive control: it read the jobs and both Windows logs, and went on to the artifact (step 2).
        expect(jobReads(w).length).toBe(3);
        expect(w.state.downloadDir).not.toBeNull();
        expect(h.err.join("\n")).not.toContain("Refusing");
      } finally {
        h.cleanup();
      }
    });

  test("quest published AFTER the run started is still not installable at its start: accepted", async () => {
    const h = harness();
    const w = world(excusedWorld({ questTimes: { [V]: "2026-10-20T09:00:00.000Z" } }));
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("a Windows arm showing the refusal ALONE, with no generic exit line, is accepted", async () => {
    const h = harness();
    const w = world(
      excusedWorld({
        jobLogs: {
          [WIN_X64_ID]: windowsLog([WINDOWS_REFUSAL_LINE]),
          [WIN_ARM64_ID]: windowsLog([WINDOWS_REFUSAL_LINE]),
        },
      }),
    );
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("only time[<version>] is read: an rc key or another version's key before created_at does not make quest installable", async () => {
    const h = harness();
    const w = world(
      excusedWorld({ questTimes: { [`${V}-rc.1`]: "2026-10-20T01:00:00.000Z", "0.13.0": "2026-10-07T14:53:00.000Z" } }),
    );
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  refusalSuite("each condition broken alone refuses and NAMES it", `Refusing to promote ${V}`, [
    [
      "a NON-Windows probe arm failed too",
      excusedWorld({
        jobs: dryRunJobs((jobs) =>
          jobs.map((j) => (j.id === LINUX_X64_PROBE_ID ? { ...j, conclusion: "failure" } : j)),
        ),
      }),
      `DEC-204 (a4) excuse refused, condition 1/4: a job other than a Windows release-gate-probe arm did not succeed: ${JSON.stringify(probeJobName("linux-x64"))} (failure)`,
    ],
    [
      "a job that is not a probe arm failed",
      excusedWorld({
        jobs: dryRunJobs((jobs) => jobs.map((j) => (j.id === PACKAGE_JOB_ID ? { ...j, conclusion: "failure" } : j))),
      }),
      `a job other than a Windows release-gate-probe arm did not succeed: "package + install-sanity (dry-run, never publishes)" (failure)`,
    ],
    [
      "a job OUTSIDE the by-construction set was SKIPPED",
      excusedWorld({
        jobs: dryRunJobs((jobs) => jobs.map((j) => (j.id === PACKAGE_JOB_ID ? { ...j, conclusion: "skipped" } : j))),
      }),
      `a job other than a Windows release-gate-probe arm did not succeed: "package + install-sanity (dry-run, never publishes)" (skipped)`,
    ],
    [
      "a named job skipped while the PUBLISH job RAN",
      excusedWorld({
        jobs: dryRunJobs((jobs) => jobs.map((j) => (j.id === PUBLISH_JOB_ID ? { ...j, conclusion: "success" } : j))),
      }),
      `condition 4: the publish job concluded "success", so run ${RUN} is not shown to have published nothing`,
    ],
    [
      "the publish job ABSENT from the run",
      excusedWorld({ jobs: dryRunJobs((jobs) => jobs.filter((j) => j.id !== PUBLISH_JOB_ID)) }),
      `condition 4: the publish job is absent, so run ${RUN} is not shown to have published nothing`,
    ],
    [
      "a Windows arm that was CANCELLED, not failed",
      excusedWorld({
        jobs: dryRunJobs((jobs) => jobs.map((j) => (j.id === WIN_X64_ID ? { ...j, conclusion: "cancelled" } : j))),
      }),
      `${JSON.stringify(probeJobName("win32-x64"))} (cancelled)`,
    ],
    [
      "a Windows probe that failed for ANOTHER reason (no setup-quest refusal)",
      excusedWorld({
        jobLogs: {
          ...DRY_RUN_LOGS,
          [WIN_ARM64_ID]: windowsLog([
            "##[error]npm ERR! network timeout",
            "##[error]Process completed with exit code 1.",
          ]),
        },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-arm64"))} does not show setup-quest's Windows refusal`,
    ],
    [
      "a Windows probe showing only the refusal's words in the step SOURCE, never as an annotation",
      excusedWorld({
        jobLogs: { ...DRY_RUN_LOGS, [WIN_X64_ID]: windowsLog(["##[error]Process completed with exit code 1."]) },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-x64"))} does not show setup-quest's Windows refusal`,
    ],
    [
      "a Windows probe with the refusal PLUS an extra ##[error] line",
      excusedWorld({
        jobLogs: {
          ...DRY_RUN_LOGS,
          [WIN_X64_ID]: windowsLog([
            WINDOWS_REFUSAL_LINE,
            "##[error]something else broke",
            "##[error]Process completed with exit code 1.",
          ]),
        },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-x64"))} carries another ##[error] line: "##[error]something else broke"`,
    ],
    [
      "a Windows probe whose generic exit line comes BEFORE the refusal",
      excusedWorld({
        jobLogs: {
          ...DRY_RUN_LOGS,
          [WIN_X64_ID]: windowsLog(["##[error]Process completed with exit code 1.", WINDOWS_REFUSAL_LINE]),
        },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-x64"))}'s first ##[error] line is not the setup-quest refusal, and a generic exit line before it refuses`,
    ],
    [
      "a Windows probe with TWO generic exit lines after the refusal",
      excusedWorld({
        jobLogs: {
          ...DRY_RUN_LOGS,
          [WIN_ARM64_ID]: windowsLog([
            WINDOWS_REFUSAL_LINE,
            "##[error]Process completed with exit code 1.",
            "##[error]Process completed with exit code 1.",
          ]),
        },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-arm64"))} carries 3 ##[error] lines; only the refusal and at most one generic exit line after it are allowed`,
    ],
    [
      "quest already installable when the run started (publish time BEFORE created_at)",
      excusedWorld({ questTimes: { [V]: "2026-10-20T03:00:00.000Z" } }),
      `condition 3: @opum-ai/quest@${V} was already installable when the run started (published 2026-10-20T03:00:00.000Z, run created ${RUN_STARTED})`,
    ],
    [
      "quest's publish time unreadable (registry down)",
      excusedWorld({ questTimes: "fail" }),
      "condition 3: @opum-ai/quest's publish times could not be read",
    ],
    [
      "the jobs document with total_count MISSING (a partial list could pass)",
      excusedWorld({ jobs: (({ total_count, ...rest }) => rest)(dryRunJobs()) }),
      "did not read in full (25 of undefined)",
    ],
    [
      "the jobs document with total_count not an integer",
      excusedWorld({ jobs: { ...dryRunJobs(), total_count: "25" } }),
      'did not read in full (25 of "25")',
    ],
    [
      "a LOOKALIKE skipped job: a named job's exact name plus a suffix",
      excusedWorld({
        jobs: dryRunJobs((jobs) =>
          jobs.map((j) =>
            j.id === LADYBUG_OBSERVATION_ID ? { ...j, name: `${j.name} (extra)`, conclusion: "skipped" } : j,
          ),
        ),
      }),
      `a job other than a Windows release-gate-probe arm did not succeed: "Ladybug optional 1 GiB observation (ubuntu-24.04 x64) (extra)" (skipped)`,
    ],
    [
      "a LOOKALIKE of the 1 GiB observation (the suffix-less name) skipped",
      excusedWorld({
        jobs: dryRunJobs((jobs) =>
          jobs.map((j) =>
            j.id === LADYBUG_OBSERVATION_ID
              ? { ...j, name: "Ladybug optional 1 GiB observation", conclusion: "skipped" }
              : j,
          ),
        ),
      }),
      `"Ladybug optional 1 GiB observation" (skipped)`,
    ],
    [
      "TWO publish jobs, both skipped",
      excusedWorld({
        jobs: dryRunJobs((jobs) => [...jobs, { id: 999, name: "publish (npm stage, DEC-331)", conclusion: "skipped" }]),
      }),
      `condition 4: the publish job appears 2 times, so run ${RUN} is not shown to have published nothing`,
    ],
    [
      "a LOOKALIKE publish job in place of the real one (name plus a suffix)",
      excusedWorld({
        jobs: dryRunJobs((jobs) =>
          jobs.map((j) => (j.id === PUBLISH_JOB_ID ? { ...j, name: `${j.name} 2`, conclusion: "skipped" } : j)),
        ),
      }),
      `condition 4: the publish job is absent, so run ${RUN} is not shown to have published nothing`,
    ],
    [
      "a Windows arm whose log is MISSING (a 404 on the read)",
      excusedWorld({ jobLogs: { [WIN_ARM64_ID]: windowsLog() } }),
      `condition 2: the log of ${JSON.stringify(probeJobName("win32-x64"))} could not be read`,
    ],
    [
      "a Windows arm whose log is EMPTY",
      excusedWorld({ jobLogs: { ...DRY_RUN_LOGS, [WIN_X64_ID]: "" } }),
      `condition 2: ${JSON.stringify(probeJobName("win32-x64"))} does not show setup-quest's Windows refusal`,
    ],
    [
      "a refusal line that merely STARTS with the real one (not the exact line)",
      excusedWorld({
        jobLogs: {
          ...DRY_RUN_LOGS,
          [WIN_X64_ID]: windowsLog([
            `${WINDOWS_REFUSAL_LINE} And something else.`,
            "##[error]Process completed with exit code 1.",
          ]),
        },
      }),
      `condition 2: ${JSON.stringify(probeJobName("win32-x64"))} does not show setup-quest's Windows refusal`,
    ],
    [
      "quest's time[<version>] PRESENT but null (decided by key, not value)",
      excusedWorld({ questTimes: { [V]: null as unknown as string } }),
      `condition 3: @opum-ai/quest@${V}'s publish time`,
    ],
    [
      "quest's time[<version>] PRESENT but not a string",
      excusedWorld({ questTimes: { [V]: 20261020 as unknown as string } }),
      `condition 3: @opum-ai/quest@${V}'s publish time 20261020 does not parse`,
    ],
    [
      "the run's jobs unreadable",
      excusedWorld({ jobs: "fail" }),
      `condition 1: the jobs of run ${RUN} could not be read`,
    ],
    [
      "the run's jobs cut off (total_count exceeds what came back)",
      excusedWorld({ jobs: { ...dryRunJobs(), total_count: 120 } }),
      "did not read in full (25 of 120)",
    ],
    [
      "a run that concluded failure with NO failed job",
      excusedWorld({ jobs: dryRunJobs((jobs) => jobs.map((j) => ({ ...j, conclusion: "success" }))) }),
      "no job failed, so there is no Windows probe arm to excuse",
    ],
  ]);

  test("a run that was CANCELLED, or any non-failure conclusion, is never excused and reads no jobs", async () => {
    const h = harness();
    const w = world(excusedWorld({ run: { conclusion: "cancelled", created_at: RUN_STARTED } }));
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(1);
      expect(h.err.join("\n")).toContain(`run ${RUN} concluded "cancelled", not "success"`);
      expect(jobReads(w)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("the excuse waives ONLY the conclusion: a failed run of ANOTHER commit still refuses on that", async () => {
    const h = harness();
    const w = world(
      excusedWorld({ run: { conclusion: "failure", created_at: RUN_STARTED, head_sha: "e".repeat(40) } }),
    );
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(1);
      expect(h.err.join("\n")).toContain(`but the tag peels to ${COMMIT}`);
      expect(jobReads(w)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("a SUCCESSFUL run never reads its jobs", async () => {
    const h = harness();
    const w = world();
    try {
      expect(await h.go(["--record", h.record, "--dry-run"], w)).toBe(0);
      expect(jobReads(w)).toEqual([]);
      expect(h.out.join("\n")).not.toContain("DEC-204");
    } finally {
      h.cleanup();
    }
  });

  test("the job log is read with --allow-escape-sequences: gh refuses a coloured log without it (measured on 39366418979)", () => {
    expect(jobLogReadArgs(WIN_X64_ID)).toContain("--allow-escape-sequences");
    expect(jobLogReadArgs(WIN_X64_ID).at(-1)).toBe(`repos/opum-ai/opum-context/actions/jobs/${WIN_X64_ID}/logs`);
  });

  test("errorAnnotations: only a line that STARTS with the annotation counts, timestamp and BOM stripped", () => {
    expect(errorAnnotations(windowsLog())).toEqual([
      WINDOWS_REFUSAL_LINE,
      "##[error]Process completed with exit code 1.",
    ]);
    expect(errorAnnotations(`2026-10-20T03:54:36.1Z echo "##[error]inside a command"`)).toEqual([]);
  });

  test("evaluateWindowsProbeExcuse: an ABSENT publish time counts as not installable; the three readers are injected", async () => {
    const calls: string[] = [];
    const verdict = await evaluateWindowsProbeExcuse({
      run: { created_at: RUN_STARTED },
      runId: RUN,
      version: V,
      readJobs: async () => {
        calls.push("jobs");
        return dryRunJobs();
      },
      readJobLog: async (id: number) => {
        calls.push(`log ${id}`);
        return windowsLog();
      },
      readQuestPublishTimes: async () => {
        calls.push("times");
        return JSON.stringify({ created: "2026-01-01T00:00:00.000Z" });
      },
    });
    expect(verdict).toEqual({
      excused: true,
      excusedJobs: [probeJobName("win32-arm64"), probeJobName("win32-x64")],
      failed: [],
    });
    expect(calls).toEqual(["jobs", `log ${WIN_ARM64_ID}`, `log ${WIN_X64_ID}`, "times"]);
  });
});

describe("scripts/promote-latest.mjs: STEP 7 waits out registry read lag (LCLI-689)", () => {
  const NAP = { sleep: async () => {} };
  const run = async (lagReads: number, window: string | undefined, lagProbes = 0) => {
    const h = harness();
    const w = world({ lagReads, lagProbes });
    const env: Record<string, string | undefined> = { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: window };
    const code = await main(["--record", h.record, "--promote", "--release-run", RUN, "--without-alias"], {
      run: w.run,
      env,
      out: (l) => h.out.push(l),
      err: (l) => h.err.push(l),
      readPackageVersion: async () => V,
      verifyOptions: NAP,
    });
    const text = h.text();
    h.cleanup();
    return { code, text, w };
  };

  test("readLagAttempts: one read at the start, then one per delay until the window is spent", () => {
    expect(readLagAttempts("0")).toBe(1);
    expect(readLagAttempts("14")).toBe(1);
    expect(readLagAttempts("15")).toBe(2);
    expect(readLagAttempts("1800")).toBe(121);
    expect(readLagAttempts("30", 0)).toBe(1);
    // A window that is not a number still reads once: zero reads fail closed, with nothing printed to say why.
    expect(readLagAttempts("abc")).toBe(1);
  });

  test("a read that lags and then converges passes within the window, and the release step still runs", async () => {
    // Window 30s at 15s apart is 3 reads: two stale ones, then the converged one.
    const { code, text, w } = await run(2, "30");
    expect(code).toBe(0);
    expect(text).not.toContain("the registry does not serve");
    expect(text).toContain("STEP 7: re-reading latest on all 7 packages for up to 30s");
    expect(text).toContain("STEP 7: re-reading @opum-ai/context@");
    expect(w.calls.some((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create")).toBe(true);
    expect(w.calls.some((c) => c[0] === "bash" && c[1] === README_READBACK_SCRIPT)).toBe(true);
  });

  test("the launcher integrity read lags and converges inside the window (the waitOptions wiring on verifyFinalLauncher)", async () => {
    const { code, w } = await run(0, "30", 2);
    expect(code).toBe(0);
    expect(w.calls.some((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create")).toBe(true);
  });

  test("an integrity that is never served within the window exits 1 with the RE-READ remedy, not --rollback", async () => {
    const { code, text, w } = await run(0, "30", 3);
    expect(code).toBe(1);
    expect(text).toContain("never served");
    expect(text).toContain("Nothing was rolled back");
    expect(text).not.toContain("put every latest back");
    expect(w.writes.some((l) => l.includes(`@${PRIOR} latest`))).toBe(false);
    expect(w.calls.some((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create")).toBe(false);
  });

  // LCLI-748 (DEC-225): a RESUME whose launcher reads absent, or present with no integrity, while a
  // platform's latest already reads X is read lag until proven otherwise. Each case below leaves the
  // first run's record behind (a failed publish), then resumes against a registry whose platforms
  // already read V.
  const resumeAt = async (options: Parameters<typeof world>[0], window: string | undefined) => {
    const h = harness();
    try {
      expect(await h.go(["--record", h.record, "--promote"], world({ failPublish: true }))).toBe(1);
      const w = world({
        tags: { "@opum-ai/context-darwin-arm64": { latest: V }, "@opum-ai/context-darwin-x64": { latest: V } },
        ...options,
      });
      const code = await main(["--record", h.record, "--promote", "--release-run", RUN, "--without-alias"], {
        run: w.run,
        env: { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: window },
        out: (l) => h.out.push(l),
        err: (l) => h.err.push(l),
        readPackageVersion: async () => V,
        verifyOptions: NAP,
      });
      return { code, w, text: h.text() };
    } finally {
      h.cleanup();
    }
  };
  const launcherBytes = () => artifact().get(X_FILE) as Buffer;
  const publishes = (w: World) => w.writes.filter((l) => l.startsWith("publish "));

  test("a resume whose launcher reads absent while a platform reads X waits, and moves the tag instead of publishing once it is served", async () => {
    const { code, w, text } = await resumeAt({ xPublished: launcherBytes(), lagProbes: 2 }, "30");
    expect(code).toBe(0);
    expect(text).toContain("reads absent while a platform's latest already reads");
    // The version is already on npm: its tag moves by dist-tag, and nothing is published over it.
    expect(publishes(w)).toEqual([]);
    expect(w.writes).toContain(`dist-tag add ${LAUNCHER}@${V} latest`);
    for (const name of RELEASE_PACKAGES) expect(w.tags[name]?.latest).toBe(V);
  });

  test("a failed dist-tags read inside the gate refuses with nothing moved instead of publishing", async () => {
    // The lagged-resume state (launcher published but not yet served, a platform at V) with the
    // platforms' dist-tags reads failing: a fail-open read would take "no platform at X" and publish.
    const { code, w, text } = await resumeAt(
      { xPublished: launcherBytes(), lagProbes: 99, failPlatformTagReadsAfter: PLATFORM_PACKAGES.length },
      "30",
    );
    expect(code).toBe(1);
    expect(text).toContain("dist-tags read that decides whether it is already published failed");
    expect(text).toContain("Nothing has moved");
    expect(publishes(w)).toEqual([]);
    expect(w.writes).toEqual([]);
  });

  test("a resume whose launcher is never served inside the window exits 1 with nothing moved", async () => {
    const { code, w, text } = await resumeAt({ xPublished: launcherBytes(), lagProbes: 99 }, "30");
    expect(code).toBe(1);
    expect(text).toContain("Nothing has moved");
    expect(text).toContain(`npm view ${LAUNCHER}@${V} dist.integrity`);
    expect(w.writes).toEqual([]);
  });

  test("the refusal names the escape, and a single-read window (0, or under 15s) publishes a launcher a crash left unpublished", async () => {
    const refused = await resumeAt({ xPublished: launcherBytes(), lagProbes: 99 }, "30");
    expect(refused.text).toContain("re-run with REGISTRY_WINDOW_SECONDS=0");
    // The launcher is genuinely absent (no xPublished) and a platform reads V: the crashed-resume state.
    for (const window of ["0", "14"]) {
      const { code, w, text } = await resumeAt({}, window);
      expect(code).toBe(0);
      expect(text).not.toContain("Step 8:");
      expect(publishes(w)).toEqual([publishLine(w)]);
    }
    // The same state at a window that engages the gate waits and refuses: the gate cannot tell them apart.
    const waited = await resumeAt({}, "30");
    expect(waited.code).toBe(1);
    expect(publishes(waited.w)).toEqual([]);
  });

  test("a present launcher with no dist.integrity is read lag at the preflight too: it waits, then refuses with nothing moved", async () => {
    const { code, w, text } = await resumeAt({ xPublished: launcherBytes(), publishedIntegrity: "" }, "30");
    expect(code).toBe(1);
    expect(text).toContain("present without a dist.integrity");
    expect(text).toContain("Nothing has moved");
    expect(text).not.toContain("needs a new version");
    expect(w.writes).toEqual([]);
  });

  test("a true mismatch is still refused as 'needs a new version', after the lag clears", async () => {
    const { code, w, text } = await resumeAt(
      { xPublished: launcherBytes(), lagProbes: 1, publishedIntegrity: "sha512-someone-else" },
      "30",
    );
    expect(code).toBe(1);
    expect(text).toContain("needs a new version, not a rerun");
    expect(text).toContain("sha512-someone-else");
    expect(w.writes).toEqual([]);
  });

  test("--rollback's restore check reads for the whole window, announces it, and an invalid window reads exactly as many times as the default", async () => {
    const rollbackReads = async (window: string | undefined) => {
      const h = harness();
      try {
        expect(await h.go(["--record", h.record, "--promote"], world())).toBe(0);
        const w = world({
          receipt: undefined,
          pass1: undefined,
          tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }])),
          staleLauncherLatest: V,
        });
        const code = await main(["--rollback", h.record], {
          run: w.run,
          env: { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: window },
          out: (l) => h.out.push(l),
          err: (l) => h.err.push(l),
          readPackageVersion: async () => V,
          verifyOptions: NAP,
        });
        return {
          code,
          reads: w.calls.filter((c) => c[0] === "npm" && c[1] === "view" && c[2] === LAUNCHER && c[3] === "dist-tags")
            .length,
          out: h.out.join("\n"),
          err: h.err.join("\n"),
        };
      } finally {
        h.cleanup();
      }
    };
    const short = await rollbackReads("30");
    const dflt = await rollbackReads(undefined);
    const bad = await rollbackReads("1e12");
    expect(short.code).toBe(1);
    expect(dflt.code).toBe(1);
    expect(short.out).toContain("for up to 30s (REGISTRY_WINDOW_SECONDS) to confirm the restore");
    // 1800s at 15s apart is 121 reads, 30s is 3: the default window reads 118 more times.
    expect(dflt.reads - short.reads).toBe(118);
    // An invalid window falls back to the default, not to one read and not to an unbounded wait.
    expect(bad.reads).toBe(dflt.reads);
    expect(bad.err).toContain("the restore check uses the default 1800s");
  });

  test("--rollback with a window that is not a bounded whole number uses the 1800s default and says so", async () => {
    for (const bad of ["1e12", "30m"]) {
      const h = harness();
      const promoted = world();
      try {
        expect(await h.go(["--record", h.record, "--promote"], promoted)).toBe(0);
        const w = world({
          receipt: undefined,
          pass1: undefined,
          tags: Object.fromEntries(RELEASE_PACKAGES.map((n) => [n, { latest: V }])),
        });
        expect(await h.go(["--rollback", h.record], w, { NPM_TOKEN: "", REGISTRY_WINDOW_SECONDS: bad })).toBe(0);
        expect(h.err.join("\n")).toContain(`REGISTRY_WINDOW_SECONDS "${bad}" is not a whole number of seconds`);
        expect(h.err.join("\n")).toContain("the restore check uses the default 1800s");
      } finally {
        h.cleanup();
      }
    }
  });

  test("a read that never converges still fails at exit 1, names what it read, and cuts no release", async () => {
    // Three stale reads exhaust a 3-read window: the same lag one read longer.
    const { code, text, w } = await run(3, "30");
    expect(code).toBe(1);
    expect(text).toContain(`${LAUNCHER}: latest reads "${PRIOR}", expected ${V}`);
    expect(text).toContain("after 3 reads (REGISTRY_WINDOW_SECONDS 30)");
    expect(text).toContain("Nothing was rolled back");
    expect(text).toContain("--promote");
    expect(w.writes.some((l) => l.includes(`@${PRIOR} latest`))).toBe(false);
    expect(w.calls.some((c) => c[0] === "gh" && c[1] === "release" && c[2] === "create")).toBe(false);
  });

  test("with no window set the default (1800s) is used, not the old 10 reads", async () => {
    const { code } = await run(50, undefined);
    expect(code).toBe(0);
  });
});
