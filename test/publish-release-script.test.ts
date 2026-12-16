import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { REGISTRY_WINDOW } from "../scripts/promote-latest.mjs";

// Exercises scripts/publish-release.sh end to end with `gh` and `npm` stubbed, so the
// prerequisite automation, the digest provenance split and the cwd-independence claim
// (LCLI-489) are covered by a test rather than by a comment. Nothing here touches the
// network or the registry: --dry-run stops before both mutating calls, and the stubs
// answer every read the script makes.

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "publish-release.sh");

// `lint · typecheck · test (windows-latest)` is a REQUIRED check on this repo, and this suite
// drives a macOS release script: it shells out to `security` (Keychain) and `shasum`, neither
// of which Git Bash provides. The script is only ever run from the operator's Mac, so the
// honest thing is to skip rather than stub the platform away and claim Windows coverage.
// The PATH join below still uses the platform delimiter — joining with ":" on Windows
// silently destroys the inherited PATH, which is how this first went red.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

// A TIME BUDGET FOR THIS FILE, not a bound on any one command. Every case spawns the real release
// script end to end, about 1.2s each in isolation, and several cases spawn it four times. Measured
// with junit timings on 2026-09-26: the four-run "a partial override refuses" case took 4.93s alone
// and 5.82s under the full suite, against bun's 5s default. The LCLI-613 parity step added about
// 50ms per invocation (10 runs of the checker: 483ms), which tipped an already-marginal case over;
// it did not create the margin. A hang still fails, at 30s.
setDefaultTimeout(30_000);
const VERSION = "9.9.9";
const RUN_ID = "4242424242";
const ATTEMPT = "3";
const COMMIT = "ea3813ae39fd9c9bba1e5e24e32a4c73e1611480";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
// The launcher STAGES as X-rc.N and the X launcher is carried beside it, never published
// (constitution Article 3 clause 5 as amended by ODOC-302, LCLI-621).
const LAUNCHER_RC = `${VERSION}-rc.1`;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// What `npm view` does for a name@version that is not on the registry: exit 1 with npm's E404 on
// stderr. The script reads "absent" ONLY from that (LCLI-621 review); a silent failure is unreadable.
const NPM_404 = `{ echo "npm error code E404" >&2; echo "npm error 404 No match found for version" >&2; exit 1; }`;
// What npm serves as dist.integrity for a tarball: the SRI sha512 of its bytes.
const integrity = (bytes: Buffer) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/**
 * Builds a workspace holding: a source of truth for the seven tarballs, per-platform
 * qualification reports carrying each tarball's real digest, and stub gh/npm/security
 * executables. `corruptPlatform` lets a test flip one recorded digest to prove the
 * independent check actually bites.
 */
function makeWorkspace(
  options: { corruptPlatform?: string; legacyAttemptNames?: boolean; staleRootReadme?: boolean } = {},
) {
  const root = mkdtempSync(resolve(tmpdir(), "lore-publish-test-"));
  const source = resolve(root, "npm-packages");
  const reports = resolve(root, "reports");
  const bin = resolve(root, "bin");
  for (const dir of [source, reports, bin]) mkdirSync(dir, { recursive: true });

  const digests = new Map<string, string>();
  for (const name of PLATFORMS) {
    const file = `opum-ai-context-${name}-${VERSION}.tgz`;
    const bytes = Buffer.from(`fake platform tarball for ${name} @ ${VERSION}\n`);
    writeFileSync(resolve(source, file), bytes);
    digests.set(name, sha256(bytes));
  }
  // THE ROOT LAUNCHER IS A REAL TARBALL, not a text file standing in for one, because since
  // LCLI-510 the script reads package/README.md back out of it and refuses to publish when the
  // packed README disagrees with the packed package.json. A stub whose bytes are not a gzip
  // stream makes that gate fail as "could not read" on every test, which is indistinguishable
  // from the gate working and is how a fixture quietly becomes the thing under test.
  //
  // Its README is produced by the REAL generator (`--write`), never restated here: a fixture
  // carrying its own copy of the generated text passes happily while the two drift apart, which
  // is the same defect shape LCLI-510 itself is about.
  // BOTH LAUNCHERS (LCLI-621). The staged one is X-rc.N, pinning the platforms at exactly X, and
  // `rootTarball` names it because it is the launcher this script publishes. The carried X one is
  // packed from the same template, so the pair passes scripts/launcher-equivalence.mjs.
  const manifestFor = (version: string) =>
    JSON.stringify(
      {
        name: "@opum-ai/context",
        version,
        optionalDependencies: Object.fromEntries(PLATFORMS.map((name) => [`@opum-ai/context-${name}`, VERSION])),
      },
      null,
      2,
    );
  const packLauncher = (version: string, file: string, stale: boolean) => {
    const rootStage = resolve(root, `stage-${version}`);
    const rootPkg = resolve(rootStage, "package");
    mkdirSync(rootPkg, { recursive: true });
    // `stale` reproduces LCLI-510 exactly: the README is generated against the PREVIOUS version
    // and package.json is then bumped, which is what post-tag bookkeeping produces.
    writeFileSync(resolve(rootPkg, "package.json"), manifestFor(stale ? version.replace(VERSION, "9.9.8") : version));
    writeFileSync(
      resolve(rootPkg, "README.md"),
      [
        "# lore",
        "",
        // Markers sit AFTER text on their line, as the real README requires: a line whose content
        // begins with `<!--` starts a CommonMark HTML block and renders the rest of the line raw.
        "- Published on npm as<!--lore-version:published-bullet:begin--><!--lore-version:published-bullet:end-->",
        "",
        "> **Status:<!--lore-version:status:begin--><!--lore-version:status:end-->",
        "",
      ].join("\n"),
    );
    execFileSync("node", [
      resolve(import.meta.dir, "..", "scripts", "shipped-readme-version.mjs"),
      "--write",
      "--dir",
      rootPkg,
    ]);
    if (stale) writeFileSync(resolve(rootPkg, "package.json"), manifestFor(version));
    // Bare filename + cwd, not an absolute path: GNU tar reads a Windows drive letter as a remote
    // host spec. This suite is POSIX-only today, but the pattern should not be copied wrong.
    execFileSync("tar", ["-czf", file, "package"], { cwd: rootStage });
    writeFileSync(resolve(source, file), readFileSync(resolve(rootStage, file)));
  };
  const rootTarball = `opum-ai-context-${LAUNCHER_RC}.tgz`;
  const finalTarball = `opum-ai-context-${VERSION}.tgz`;
  packLauncher(LAUNCHER_RC, rootTarball, options.staleRootReadme === true);
  packLauncher(VERSION, finalTarball, false);

  // One artifact directory per platform, named exactly as release.yml uploads it. Since
  // LCLI-487 that is run id ONLY — the attempt suffix is gone, because a name carrying the
  // attempt cannot be found by a consumer running on a later attempt. `legacyAttemptNames`
  // reproduces the pre-LCLI-487 shape, which still exists on runs qualified before the change
  // and still inside their 90-day retention.
  for (const name of PLATFORMS) {
    const suffix = options.legacyAttemptNames ? `${RUN_ID}-${ATTEMPT}` : `${RUN_ID}`;
    const dir = resolve(reports, `ladybug-package-qualification-${name}-${suffix}`);
    mkdirSync(dir, { recursive: true });
    const recorded = options.corruptPlatform === name ? "0".repeat(64) : digests.get(name);
    writeFileSync(
      resolve(dir, `ladybug-package-qualification-${name}.json`),
      JSON.stringify({
        schema: "lore.ladybug-package-qualification/4",
        mode: "qualification",
        platform: { distribution: name },
        repository: { commit: COMMIT },
        package: { platform: `@opum-ai/context-${name}`, platformTarballSha256: `sha256:${recorded}` },
      }),
    );
  }

  // The qualification receipt (LCLI-578) the gh stub serves for receipts/lore/<version>.json.
  // The DEFAULT matches these exact bytes, so every test not about the receipt still passes the
  // gate; a test about it rewrites or deletes this file. Deleting it is "no receipt": the stub
  // answers as gh does for a missing file, a 404 on stderr and a non-zero exit.
  const tarballs: Record<string, string> = {
    [rootTarball]: sha256(readFileSync(resolve(source, rootTarball))),
  };
  for (const name of PLATFORMS) tarballs[`opum-ai-context-${name}-${VERSION}.tgz`] = digests.get(name) as string;
  const receiptFile = resolve(root, "receipt.json");
  const baseReceipt = (): Record<string, unknown> => ({
    schemaVersion: 1,
    kind: "opum.qualification-receipt.v1",
    product: "lore",
    version: VERSION,
    commit: COMMIT,
    releaseRunId: Number(RUN_ID),
    runAttempt: 1,
    tarballs: { ...tarballs },
    // TASK-126 (opum-cli-e2e receipts/README.md at 4f078e6b), required from LCLI-621 on: the staged
    // rc, and opum-cli-e2e's own substitution verdict naming the carried X launcher's bytes.
    launcherVersion: LAUNCHER_RC,
    launcherSubstitution: {
      verdict: "MATCH",
      finalTarball: { filename: finalTarball, sha256: sha256(readFileSync(resolve(source, finalTarball))) },
      method: "entry by entry, X-rc.N -> X",
      mismatches: [],
    },
    verdict: "QUALIFIED",
    counts: { pass: 461, fail: 0, blocked: 2 },
    blocked: [],
    harness: { commit: "f".repeat(40), commitMeaning: "landed the baseline, not the run", baseline: "baselines/x" },
    qualifiedAt: "2026-09-25T03:11:41.334Z",
  });
  const writeReceipt = (mutate: (r: Record<string, unknown>) => void = () => {}) => {
    const r = baseReceipt();
    mutate(r);
    writeFileSync(receiptFile, JSON.stringify(r, null, 2));
  };
  writeReceipt();

  // Opum Tasks' package.json (LCLI-613, Article 3 clause 6). The DEFAULT names this same
  // version, so every test not about parity passes the gate; a parity test rewrites or deletes it.
  // Deleting it is "no such file": the stub answers as gh does, a 404 on stderr and exit 1.
  const questManifestFile = resolve(root, "quest-package.json");
  const writeQuestManifest = (manifest: unknown = { name: "@opum-ai/tasks", version: VERSION }) =>
    writeFileSync(questManifestFile, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  writeQuestManifest();

  // `gh` stub: resolves the run attempt, serves the receipt, serves npm-packages, and serves the
  // attempt-suffixed qualification artifacts by pattern. Every report download is counted, so the
  // LCLI-572 retry is asserted as exactly two attempts rather than inferred from the output.
  const patternAttempts = resolve(root, "pattern-attempts");
  writeFileSync(
    resolve(bin, "gh"),
    `#!/usr/bin/env bash
set -uo pipefail
if [ "\${1:-}" = "api" ]; then
  [ -n "\${GH_FAIL_API:-}" ] && exit 1
  case "$*" in
    *contents/package.json*)
      # PINNED like the receipt below: quest's manifest is served ONLY for the exact read
      # scripts/version-parity.mjs must make -- github.com host, the raw media type, Opum Tasks'
      # package.json at ref=dev. Any other host, header, repository or ref answers 404, so a
      # mutation that reads the wrong object refuses rather than passing.
      shift
      host=""; accept=""; path=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --hostname) host="$2"; shift 2 ;;
          -H) accept="$2"; shift 2 ;;
          *) path="$1"; shift ;;
        esac
      done
      if [ "$host" != "github.com" ] || [ "$accept" != "Accept: application/vnd.github.raw" ] \
         || [ "$path" != "repos/opum-ai/opum-tasks/contents/package.json?ref=dev" ] \
         || [ ! -f "${questManifestFile}" ]; then
        echo "gh: Not Found (HTTP 404)" >&2; exit 1
      fi
      cat "${questManifestFile}"; exit 0 ;;
    *contents/receipts/*)
      # PINNED, not pattern-matched: the receipt is served ONLY for the exact request the script
      # must make -- github.com host (so GH_HOST cannot redirect it), the raw media type, and the
      # exact repository, path and ref=main. Anything else answers as gh does for a missing file.
      # A stub that accepted any ref left a ref=dev mutation green.
      shift
      host=""; accept=""; path=""
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --hostname) host="$2"; shift 2 ;;
          -H) accept="$2"; shift 2 ;;
          *) path="$1"; shift ;;
        esac
      done
      if [ "$host" != "github.com" ] || [ "$accept" != "Accept: application/vnd.github.raw+json" ] \
         || [ "$path" != "repos/opum-ai/opum-e2e/contents/receipts/lore/${VERSION}.json?ref=main" ] \
         || [ ! -f "${receiptFile}" ]; then
        echo "gh: Not Found (HTTP 404)" >&2; exit 1
      fi
      cat "${receiptFile}"; exit 0 ;;
  esac
  echo "${ATTEMPT}"; exit 0
fi
[ -n "\${GH_FAIL_ALL:-}" ] && exit 1
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "download" ]; then
  dest=""; name=""; pattern=""
  shift 2
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -D) dest="$2"; shift 2 ;;
      -n) name="$2"; shift 2 ;;
      -p) pattern="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  mkdir -p "$dest"
  if [ -n "$name" ]; then cp "${source}"/*.tgz "$dest"/; exit 0; fi
  if [ -n "$pattern" ]; then
    n=$(( $(cat "${patternAttempts}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${patternAttempts}"
    if [ -n "\${GH_FAIL_PATTERN_ONCE:-}" ] && [ "$n" -eq 1 ]; then
      # A FAILED ATTEMPT THAT STILL LEFT FILES BEHIND: a stale report with a wrong digest, under a
      # differently named artifact directory so it is found as a SECOND match. Only the script
      # emptying the directory between attempts keeps it out of attempt 2's result.
      stale="$dest/ladybug-package-qualification-linux-x64-${RUN_ID}-partial"
      mkdir -p "$stale"
      printf '%s' '{"repository":{"commit":"${COMMIT}"},"package":{"platformTarballSha256":"sha256:${"0".repeat(64)}"}}' \
        > "$stale/ladybug-package-qualification-linux-x64.json"
    fi
    if [ -n "\${GH_FAIL_PATTERN:-}" ] || { [ -n "\${GH_FAIL_PATTERN_ONCE:-}" ] && [ "$n" -eq 1 ]; }; then
      echo "stub gh: error downloading ladybug-package-qualification artifacts: HTTP 502 Bad Gateway (attempt $n)" >&2
      exit 1
    fi
    # HONOUR the pattern rather than copying everything: a stub that ignores -p makes a wrong
    # or attempt-less pattern invisible to the suite, which is most of what these tests exist
    # to catch.
    matched=0
    for d in "${reports}"/*; do
      case "$(basename "$d")" in $pattern) cp -R "$d" "$dest"/; matched=1 ;; esac
    done
    [ "$matched" = 1 ] || exit 1
    exit 0
  fi
  exit 1
fi
exit 1
`,
  );

  // `npm` stub: registry reachable, nothing published yet. `npm view` exiting non-zero is
  // how the script decides a version is absent, which also keeps resumability in play.
  writeFileSync(
    resolve(bin, "npm"),
    `#!/usr/bin/env bash
case "\${1:-}" in
  ping) exit 0 ;;
  view) ${NPM_404} ;;
  publish) echo "STUB PUBLISH $2"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  );

  // No Keychain entry — the measured 2026-09-14 state, which sends the script down the
  // ~/.npmrc fallback and must not be fatal.
  writeFileSync(resolve(bin, "security"), "#!/usr/bin/env bash\nexit 44\n");

  for (const stub of ["gh", "npm", "security"]) chmodSync(resolve(bin, stub), 0o755);
  return {
    root,
    bin,
    artifacts: resolve(root, "artifacts"),
    digests,
    source,
    rootTarball,
    finalTarball,
    receiptFile,
    writeReceipt,
    questManifestFile,
    writeQuestManifest,
    patternAttempts: () => Number(readFileSync(patternAttempts, "utf8").trim()),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runScript(
  ws: ReturnType<typeof makeWorkspace>,
  cwd: string,
  artifacts: string,
  // An `undefined` value UNSETS that variable, including one inherited from process.env.
  extraEnv: Record<string, string | undefined> = {},
  flags: string[] = ["--dry-run"],
  bash = "bash",
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
    ARTIFACTS: artifacts,
    NPM_TOKEN: "",
    ...extraEnv,
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  const result = Bun.spawnSync({
    cmd: [bash, SCRIPT, VERSION, RUN_ID, ...flags],
    cwd,
    env: env as Record<string, string>,
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString() + result.stderr.toString(),
    stderr: result.stderr.toString(),
  };
}

describeOnPosix("scripts/publish-release.sh", () => {
  test("downloads the artifact itself when the directory is absent", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("artifact directory is empty");
      expect(r.out).toContain("downloaded 8 tarballs");
      // Nothing resolves a run attempt any more: release.yml names artifacts by run id alone
      // and sets overwrite:true, so one run is one consistent set (LCLI-487). Asserted on the
      // removed MECHANISM rather than on the word "attempt", which is ordinary English the
      // script's own messages legitimately use.
      expect(r.out).not.toContain("run attempt pinned");
      expect(r.out).not.toContain("could not resolve the attempt number");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("verifies six platform tarballs against the CI-recorded digest and seals both launchers locally", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("6/6 platform tarballs match the digests CI recorded");
      expect(r.out).toContain(COMMIT);
      // The claim must stay six independently verified: neither launcher has a CI-recorded digest.
      expect(r.out).toContain("SELF-SEAL ONLY");
      expect(r.out).toContain("6 independently verified, 2 launchers locally sealed (1 staged, 1 carried)");
      // Assert the shape of the claim, not the absence of one historical wording: the old
      // `not.toContain("all 7 artifacts verified")` passed for any other over-claim.
      expect(r.out).not.toMatch(/7 (independently )?verified/);
      expect(r.out).not.toMatch(/all seven .* verified/i);
      expect(r.out).toMatch(/6 independently verified, 2 launchers locally sealed/);
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses to publish when a platform tarball does not match its recorded digest", () => {
    const ws = makeWorkspace({ corruptPlatform: "linux-x64" });
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("DIGEST MISMATCH");
      expect(r.out).toContain("@opum-ai/context-linux-x64");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("re-downloads over an incomplete directory instead of publishing a partial family", () => {
    const ws = makeWorkspace();
    try {
      mkdirSync(ws.artifacts, { recursive: true });
      writeFileSync(resolve(ws.artifacts, `opum-ai-context-linux-x64-${VERSION}.tgz`), "stale");
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("INCOMPLETE: 1 of 8");
      expect(r.out).toContain("6/6 platform tarballs match");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("behaves identically from any working directory, including from inside the artifacts directory", () => {
    // The 0.6.2 defect: a handed-over `cd` left the shell inside the artifacts directory and
    // a relative glob resolved inside itself, reporting 0 tarballs. Same absolute ARTIFACTS,
    // three different cwds, byte-identical output apart from paths that legitimately vary.
    const ws = makeWorkspace();
    try {
      const fromRoot = runScript(ws, ws.root, ws.artifacts);
      expect(fromRoot.code).toBe(0);

      const fromRepo = runScript(ws, resolve(import.meta.dir, ".."), ws.artifacts);
      const fromInside = runScript(ws, ws.artifacts, ws.artifacts);

      expect(fromRepo.code).toBe(0);
      expect(fromInside.code).toBe(0);
      expect(fromInside.out).toContain("artifacts already present: 8 tarballs");
      expect(fromRepo.out).toBe(fromInside.out);
    } finally {
      ws.cleanup();
    }
  });

  test("a relative ARTIFACTS is resolved against the caller's cwd, not silently re-rooted", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, "artifacts");
      expect(r.code).toBe(0);
      // Resolved to an absolute path under the cwd it was invoked from.
      expect(r.out).toContain(ws.artifacts);
      expect(readFileSync(resolve(ws.artifacts, "SHA256SUMS.txt"), "utf8")).toContain(ws.rootTarball);
    } finally {
      ws.cleanup();
    }
  });

  test("the DEFAULT artifacts path survives being the cwd — the exact 0.6.2 reproduction", () => {
    // No ARTIFACTS override, so the script uses its own default (release-<version> beside
    // itself) and the operator's shell sits inside that very directory. Before LCLI-489 the
    // default was relative to `dirname $0`, so the glob resolved INSIDE ITSELF and reported
    // zero tarballs — indistinguishable from a failed download, and it cost a round trip.
    const ws = makeWorkspace();
    try {
      const scriptDir = resolve(ws.root, "scripts");
      mkdirSync(scriptDir, { recursive: true });
      const copied = resolve(scriptDir, "publish-release.sh");
      writeFileSync(copied, readFileSync(SCRIPT));
      chmodSync(copied, 0o755);
      // The shipped-README gate (LCLI-510) is a sibling the script resolves relative to its own
      // location, so a copy of publish-release.sh WITHOUT it is not a deployment that exists in
      // the repository. Copy both, or this test measures a missing file rather than the
      // cwd-independence it is named for.
      // The version-parity checker (LCLI-613) is the same kind of sibling, and runs first: without
      // it the copy refuses at the gate, which proves the gate fails closed and nothing else.
      // The launcher equivalence gate (LCLI-621) is a third such sibling, and the pass-1 receipt
      // evaluator (pair-receipt.mjs, shared with promote-latest.mjs since LCLI-621) a fourth. The
      // shared is-main helper (LCLI-637) is imported by three of the copies, so it is a fifth.
      for (const sibling of [
        "shipped-readme-version.mjs",
        "version-parity.mjs",
        "release-peer.mjs",
        "launcher-equivalence.mjs",
        "pair-receipt.mjs",
        "is-main.mjs",
      ])
        writeFileSync(resolve(scriptDir, sibling), readFileSync(resolve(import.meta.dir, "..", "scripts", sibling)));

      const defaultArtifacts = resolve(scriptDir, `release-${VERSION}`);
      mkdirSync(defaultArtifacts, { recursive: true });

      const run = (cwd: string, relativeInvocation: string) =>
        Bun.spawnSync({
          cmd: ["bash", relativeInvocation, VERSION, RUN_ID, "--dry-run"],
          cwd,
          env: { ...process.env, PATH: `${ws.bin}${delimiter}${process.env.PATH}`, ARTIFACTS: "", NPM_TOKEN: "" },
        });

      // First from outside, populating the default directory.
      const outside = run(ws.root, "scripts/publish-release.sh");
      const outsideOut = outside.stdout.toString() + outside.stderr.toString();
      expect(outsideOut).toContain("downloaded 8 tarballs");
      expect(outside.exitCode).toBe(0);

      // Then from INSIDE it — the shape that broke.
      const inside = run(defaultArtifacts, "../publish-release.sh");
      const insideOut = inside.stdout.toString() + inside.stderr.toString();
      expect(insideOut).toContain("artifacts already present: 8 tarballs");
      expect(insideOut).not.toContain("is empty");
      expect(insideOut).not.toContain("INCOMPLETE");
      expect(inside.exitCode).toBe(0);

      // The two runs differ only where they legitimately should: the first downloads and
      // seals, the second finds both already done. Everything that constitutes the actual
      // verification must be identical, and must name the same absolute directory.
      const substantive = (out: string) =>
        out
          .split("\n")
          .filter((line) =>
            /verified @opum-ai|6\/6 platform tarballs|independently verified, 2 launchers locally sealed|root launcher digest/.test(
              line,
            ),
          )
          .join("\n");
      expect(substantive(insideOut)).toBe(substantive(outsideOut));
      expect(substantive(insideOut)).toContain("6/6 platform tarballs match");
      expect(insideOut).toContain(defaultArtifacts);
    } finally {
      ws.cleanup();
    }
  });

  test("reports the shape of a credential and refuses one that is not an npm token", () => {
    const ws = makeWorkspace();
    try {
      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID, "--dry-run"],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: "not-an-npm-token-24ch",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(out).toContain("prefix=OTHER");
      expect(out).toContain("NOT shaped like an npm token");
      // The value itself must never be echoed.
      expect(out).not.toContain("not-an-npm-token-24ch");
      expect(out).not.toContain("STUB PUBLISH");
      expect(result.exitCode).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses to publish a root tarball whose packed README names the PREVIOUS version (LCLI-510)", () => {
    // THE DEFECT, reproduced on the path that actually publishes today. release.yml's `package`
    // job gates the tarball IT packs; this script publishes whatever is in its artifacts
    // directory, which the usage text says an operator may populate by hand — and the root
    // launcher is the only one of the seven with no independently recorded qualification digest,
    // so it is simultaneously the weakest-checked artifact and the only one carrying README.md.
    const ws = makeWorkspace({ staleRootReadme: true });
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("packed README disagrees with the package.json being published");
      expect(r.out).toContain("A3.2");
      // It must refuse BEFORE the registry write, not report afterwards — a published version
      // page is immutable, so a check that fires after publishing cannot be a gate.
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("a stale manifest covering only some tarballs is detected, not silently trusted", () => {
    // `shasum -c` checks ONLY the lines a manifest contains, so a leftover manifest listing
    // 1 of 7 exits 0 while verifying almost nothing — and the tarball most likely to go
    // unchecked that way is the root launcher, the one the local seal exists for.
    const ws = makeWorkspace();
    try {
      expect(runScript(ws, ws.root, ws.artifacts).code).toBe(0);
      const manifest = resolve(ws.artifacts, "SHA256SUMS.txt");
      const firstLine = readFileSync(manifest, "utf8").split("\n")[0];
      writeFileSync(manifest, `${firstLine}\n`);

      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("does not cover every tarball");
      expect(r.out).toContain("NO cross-run check");
      expect(r.code).toBe(0);
      // And it really did reseal: the manifest covers all eight again.
      expect(readFileSync(manifest, "utf8").trim().split("\n")).toHaveLength(8);
    } finally {
      ws.cleanup();
    }
  });

  test("a complete manifest still catches a root launcher altered after sealing", () => {
    const ws = makeWorkspace();
    try {
      expect(runScript(ws, ws.root, ws.artifacts).code).toBe(0);
      writeFileSync(resolve(ws.artifacts, ws.rootTarball), "TAMPERED ROOT LAUNCHER");

      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("LOCAL DIGEST MISMATCH");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("a failure fetching the qualification reports refuses rather than falling back to a local seal", () => {
    // These reports carry the ONLY independently recorded digests for the platform tarballs.
    // Without them the digest check would be a local self-seal, which is not what the script
    // claims, so it must refuse rather than quietly downgrade what it is asserting.
    const ws = makeWorkspace();
    try {
      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID, "--dry-run"],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: "",
          GH_FAIL_PATTERN: "1",
          REPORT_RETRY_DELAY_SECONDS: "0",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(out).toContain("could not download the qualification reports");
      expect(out).not.toContain("independently verified");
      expect(out).not.toContain("STUB PUBLISH");
      expect(result.exitCode).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses a legacy run carrying reports from MORE THAN ONE attempt", () => {
    // The only shape that makes the widened `...-<run_id>*` pattern ambiguous: a run qualified
    // before the names lost their attempt suffix that also had several attempts. Both attempts'
    // directories match, so two files share the report basename. Picking one by readdir order
    // would compare digests from a different build against the newest attempt's tarballs — a
    // loud failure whose remedy text would then send the operator in a circle. It must refuse.
    const ws = makeWorkspace({ legacyAttemptNames: true });
    try {
      // A second attempt's directory for one platform, carrying a deliberately wrong digest so
      // that silently choosing it would be visible as a digest mismatch rather than a refusal.
      const other = resolve(ws.root, "reports", `ladybug-package-qualification-linux-x64-${RUN_ID}-1`);
      mkdirSync(other, { recursive: true });
      writeFileSync(
        resolve(other, "ladybug-package-qualification-linux-x64.json"),
        JSON.stringify({
          schema: "lore.ladybug-package-qualification/4",
          mode: "qualification",
          platform: { distribution: "linux-x64" },
          repository: { commit: COMMIT },
          package: { platform: "@opum-ai/context-linux-x64", platformTarballSha256: `sha256:${"1".repeat(64)}` },
        }),
      );

      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("AMBIGUOUS");
      expect(r.out).toContain("more than one qualification report");
      expect(r.out).not.toContain("DIGEST MISMATCH");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("reads reports from a run qualified BEFORE the names lost their attempt suffix", () => {
    // A release can legitimately be published from an older run still inside its 90-day
    // artifact retention, whose directories are `...-<run_id>-<attempt>`. The report is
    // located by search rather than by constructing the directory name, so both shapes work.
    const ws = makeWorkspace({ legacyAttemptNames: true });
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("6/6 platform tarballs match the digests CI recorded");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("a qualification report with no repository.commit fails instead of agreeing vacuously", () => {
    const ws = makeWorkspace();
    try {
      // Strip the commit from every report: "" was doing double duty as both "not seeded
      // yet" and "field missing", so six reports all missing it used to agree with silence.
      for (const name of PLATFORMS) {
        const file = resolve(
          ws.root,
          "reports",
          `ladybug-package-qualification-${name}-${RUN_ID}`,
          `ladybug-package-qualification-${name}.json`,
        );
        const report = JSON.parse(readFileSync(file, "utf8"));
        report.repository = {};
        writeFileSync(file, JSON.stringify(report));
      }
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("records no repository.commit");
      expect(r.out).not.toContain("all on commit unknown");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("--verify-only reports registry state with no artifacts and no working gh", () => {
    // The propagation-timeout message tells an operator who has just completed the
    // irreversible step to re-check with --verify-only, so it must not need gh, the network,
    // or an artifact that may already have aged out of its 90-day retention.
    const ws = makeWorkspace();
    try {
      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID, "--verify-only"],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: resolve(ws.root, "does-not-exist"),
          NPM_TOKEN: "",
          GH_FAIL_ALL: "1",
          GH_FAIL_API: "1",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(out).toContain("skipping artifacts and digests");
      expect(out).toContain("registry state for");
      expect(out).not.toContain("failed to download");
      expect(result.exitCode).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses a directory holding more tarballs than the release has", () => {
    const ws = makeWorkspace();
    try {
      expect(runScript(ws, ws.root, ws.artifacts).code).toBe(0);
      writeFileSync(resolve(ws.artifacts, "opum-ai-context-1.2.3.tgz"), "a tarball from another release");
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("MORE than the 8");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).not.toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("rejects a tag-shaped version before doing any work", () => {
    // `v0.6.2` is an easy paste from `git tag`. It used to sail through the download and
    // every digest step and die much later on a missing file built from the wrong name.
    const ws = makeWorkspace();
    try {
      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, `v${VERSION}`, RUN_ID, "--dry-run"],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: "",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(out).toContain(`pass the VERSION, not the tag: '${VERSION}'`);
      expect(out).not.toContain("downloading npm-packages");
      expect(result.exitCode).toBe(2);
    } finally {
      ws.cleanup();
    }
  });

  test("accepts a correctly shaped token and reports length and prefix only", () => {
    const ws = makeWorkspace();
    try {
      const token = `npm_${"a".repeat(36)}`;
      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID, "--dry-run"],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: token,
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(out).toContain("length=40 prefix=npm_ internal_whitespace=no");
      expect(out).toContain("source: NPM_TOKEN");
      expect(out).not.toContain(token);
      expect(result.exitCode).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  // LCLI-502: publish ORDER (platform packages before the root launcher) is necessary but not
  // sufficient — 0.7.0 published in that order and the registry's READ API still resolved the
  // root launcher 121s before the last platform package. This test runs the REAL (non-dry-run)
  // publish path — --dry-run stops before `npm publish` is ever invoked, so it cannot observe
  // publish ORDER at all — with a custom npm stub that delays ONE platform package's registry
  // visibility by exactly one poll, and asserts from a call log that the root launcher's
  // `npm publish` never fires until that package's delayed visibility actually resolves.
  test("holds the root launcher until a delayed platform package is registry-visible, not merely published (LCLI-502)", () => {
    const ws = makeWorkspace();
    try {
      const log = resolve(ws.root, "npm-calls.log");
      const state = resolve(ws.root, "npm-state");
      writeFileSync(log, "");
      const delayed = "@opum-ai/context-linux-x64";

      // Overwrite the shared npm stub for this one test only. `view` reports a package MISSING
      // until this stub's OWN `publish` branch has recorded it (a marker file) — a package can
      // never appear visible before it was actually published. Once published, every package is
      // visible immediately EXCEPT `delayed`, which reports one more MISS before its first HIT —
      // reproducing "the PUT returned, the registry read has not caught up yet" without staging
      // a claim about WHY. Every view/publish call is appended to `log`, in order, which is what
      // the assertions below read to prove ordering rather than mere absence of a crash.
      writeFileSync(
        resolve(ws.bin, "npm"),
        `#!/usr/bin/env bash
set -uo pipefail
LOG="${log}"
STATE="${state}"
VERSION="${VERSION}"
DELAYED="${delayed}"
mkdir -p "$STATE"
# Package names contain "/" (the @opum-ai/ scope), which cannot appear inside a single path
# segment used as a marker filename -- sanitise before ever touching or testing a marker path.
safe() { printf '%s' "\${1//\\//_}"; }
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"
    field="\${3:-}"
    case "$field" in
      dist-tags.*) name="$spec" ;;
      *) name="\${spec%@*}" ;;
    esac
    if [ ! -f "$STATE/published-$(safe "$name")" ]; then
      echo "VIEW-MISS $name (not yet published)" >> "$LOG"
      ${NPM_404}
    fi
    if [ "$name" = "$DELAYED" ]; then
      n=0
      [ -f "$STATE/delayed-count" ] && n="$(cat "$STATE/delayed-count")"
      n=$((n+1))
      echo "$n" > "$STATE/delayed-count"
      if [ "$n" -le 1 ]; then
        echo "VIEW-MISS $name (staged-visibility-lag #$n)" >> "$LOG"
        ${NPM_404}
      fi
      echo "VIEW-HIT $name (#$n)" >> "$LOG"
      echo "$VERSION"
      exit 0
    fi
    echo "VIEW-HIT $name" >> "$LOG"
    echo "$VERSION"
    exit 0
    ;;
  publish)
    tarball="$2"
    base="$(basename "$tarball")"
    stripped="\${base%-$VERSION.tgz}"; stripped="\${stripped%-$VERSION-rc.*}"
    name="@opum-ai/\${stripped#opum-ai-}"
    echo "PUBLISH $name" >> "$LOG"
    touch "$STATE/published-$(safe "$name")"
    echo "STUB PUBLISH $tarball"
    exit 0
    ;;
  dist-tag) exit 0 ;;
  *) exit 0 ;;
esac
`,
      );
      chmodSync(resolve(ws.bin, "npm"), 0o755);
      // The final install-smoke step shells out to the REAL npx if unstubbed. This test uses the
      // non-dry-run path specifically to observe publish ordering, so npx must be inert too —
      // nothing here should ever touch the network.
      writeFileSync(resolve(ws.bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
      chmodSync(resolve(ws.bin, "npx"), 0o755);

      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: "",
          // Fast and bounded: the gate only needs to survive ONE backoff sleep (5s) to prove it
          // actually waited. The propagation cushion is zeroed so this test measures the GATE,
          // not the separate fixed post-visibility wait (which is not under test here).
          PROPAGATION_CUSHION_SECONDS: "0",
          REGISTRY_WINDOW_SECONDS: "90",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode).toBe(0);

      const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
      const firstIndex = (pred: (line: string) => boolean) => lines.findIndex(pred);

      const platformPublished = firstIndex((l) => l === `PUBLISH ${delayed}`);
      const lagObserved = firstIndex((l) => l.includes(`VIEW-MISS ${delayed} (staged-visibility-lag`));
      const lagResolved = firstIndex((l) => l.startsWith(`VIEW-HIT ${delayed}`));
      const rootPublished = firstIndex((l) => l === "PUBLISH @opum-ai/context");

      expect(platformPublished).toBeGreaterThanOrEqual(0);
      expect(lagObserved).toBeGreaterThanOrEqual(0);
      expect(lagResolved).toBeGreaterThanOrEqual(0);
      expect(rootPublished).toBeGreaterThanOrEqual(0);

      // The defect this guards: publish ORDER alone (every platform package's `npm publish`
      // called before the root's) is necessary but not sufficient — the script must also have
      // OBSERVED the delayed package as visible before publishing root, not merely have sent
      // its PUT first, and it must have genuinely POLLED (seen at least one MISS) rather than
      // assumed visibility from publish order.
      expect(platformPublished).toBeLessThan(lagObserved);
      expect(lagObserved).toBeLessThan(lagResolved);
      expect(lagResolved).toBeLessThan(rootPublished);

      // And the gate actually paused for it: a script that ignored the delay entirely could
      // still satisfy the ordering asserted above by accident if `wait_for_all_visible` were a
      // no-op that happened to be called late. The "waiting" progress line is printed only
      // while the shared window still has a package pending.
      expect(out).toContain("waiting  1 package(s) not visible yet");
    } finally {
      ws.cleanup();
    }
  }, 20_000);

  // LCLI-517: the OTHER end of the SAME gate. LCLI-502 proves the gate WAITS for a platform package
  // that eventually becomes visible; this proves that when one NEVER does, the poll EXPIRES, the
  // root launcher is NEVER published, and the operator is told the documented, load-bearing thing --
  // that this is not proof the publish failed, so nobody reaches for `npm unpublish`. Runs the REAL
  // (non-dry-run) publish path: --dry-run stops before `npm publish` and before the registry gate,
  // so "the root launcher was never published" would hold vacuously whether or not the gate worked.
  test("times out and never publishes the root launcher when a platform package is never registry-visible (LCLI-517)", () => {
    const ws = makeWorkspace();
    try {
      const log = resolve(ws.root, "npm-calls.log");
      const state = resolve(ws.root, "npm-state");
      writeFileSync(log, "");
      // The package that NEVER becomes visible. Its `npm publish` succeeds like every other (so
      // exhaustion here is purely a READ-API visibility failure, NOT a publish failure), but no
      // visible-marker is ever recorded for it -- so every `npm view` keeps taking the not-found
      // branch, however many times the bounded poll retries, and the poll can never resolve it.
      const invisible = "@opum-ai/context-linux-x64";

      // Overwrite the shared npm stub for this one test only. Markers are the stub's own record of
      // what the registry read WOULD show: a package reports visible only after its `publish` ran
      // and wrote its marker, EXCEPT `invisible`, whose publish deliberately writes NO marker. Every
      // view/publish call is appended to `log`, which is what the assertions below read.
      writeFileSync(
        resolve(ws.bin, "npm"),
        `#!/usr/bin/env bash
set -uo pipefail
LOG="${log}"
STATE="${state}"
VERSION="${VERSION}"
INVISIBLE="${invisible}"
mkdir -p "$STATE"
# Package names contain "/" (the @opum-ai/ scope), which cannot appear inside a single path
# segment used as a marker filename -- sanitise before ever touching or testing a marker path.
safe() { printf '%s' "\${1//\\//_}"; }
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"
    field="\${3:-}"
    case "$field" in
      dist-tags.*) name="$spec" ;;
      *) name="\${spec%@*}" ;;
    esac
    if [ ! -f "$STATE/published-$(safe "$name")" ]; then
      echo "VIEW-MISS $name (not yet published)" >> "$LOG"
      ${NPM_404}
    fi
    echo "VIEW-HIT $name" >> "$LOG"
    echo "$VERSION"
    exit 0
    ;;
  publish)
    tarball="$2"
    base="$(basename "$tarball")"
    stripped="\${base%-$VERSION.tgz}"; stripped="\${stripped%-$VERSION-rc.*}"
    name="@opum-ai/\${stripped#opum-ai-}"
    echo "PUBLISH $name" >> "$LOG"
    # INVISIBLE's publish returns 0 (npm confirmed it) but records NO visible-marker, so the
    # registry read never shows it -- the exact "publisher's PUT returned, the read never caught
    # up, PERMANENTLY" case this gate must fail on rather than publish the root launcher anyway.
    if [ "$name" != "$INVISIBLE" ]; then touch "$STATE/published-$(safe "$name")"; fi
    echo "STUB PUBLISH $tarball"
    exit 0
    ;;
  dist-tag) exit 0 ;;
  *) exit 0 ;;
esac
`,
      );
      chmodSync(resolve(ws.bin, "npm"), 0o755);
      // The install-smoke step shells out to the REAL npx if unstubbed; this test drives the
      // non-dry-run path, so npx must be inert too -- nothing here may touch the network. It is
      // never reached (the run dies before the root publish), which is the point, but stub it.
      writeFileSync(resolve(ws.bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
      chmodSync(resolve(ws.bin, "npx"), 0o755);

      const result = Bun.spawnSync({
        cmd: ["bash", SCRIPT, VERSION, RUN_ID],
        cwd: ws.root,
        env: {
          ...process.env,
          PATH: `${ws.bin}${delimiter}${process.env.PATH}`,
          ARTIFACTS: ws.artifacts,
          NPM_TOKEN: "",
          // A SHORT window so the poll EXPIRES in about a second instead of waiting out the real
          // 1800s. The cushion is zeroed -- the propagation wait is not under test and is never
          // reached once the run dies at the gate.
          PROPAGATION_CUSHION_SECONDS: "0",
          REGISTRY_WINDOW_SECONDS: "1",
        },
      });
      const out = result.stdout.toString() + result.stderr.toString();

      // (1) Exhaustion is a FAILURE, not a silent success.
      expect(result.exitCode).not.toBe(0);

      const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
      // (2) The root wrapper is NEVER published. Its `npm publish` never fires, so the registry can
      // never hold a root launcher whose optionalDependencies point at a platform package that is
      // not there. `lines` is for the stub's argv log, so this is exact-string element matching, not
      // a substring: the platform lines ("PUBLISH @opum-ai/context-linux-x64") do NOT satisfy it.
      expect(lines).not.toContain("PUBLISH @opum-ai/context");
      // A NEGATIVE is only meaningful against a positive control in the SAME invocation: the
      // platform packages WERE published (so the gate had something to wait for and did not exit
      // early for an unrelated reason), and the poll genuinely MISSED the invisible package.
      expect(lines.some((l) => l.startsWith("PUBLISH @opum-ai/context-"))).toBe(true);
      expect(lines.some((l) => l === `VIEW-MISS ${invisible} (not yet published)`)).toBe(true);

      // (3) The operator is told the two documented, load-bearing things: the TIMEOUT block's
      // "not proof the publish failed / do not unpublish" warning, and die()'s statement that the
      // root launcher was not published.
      expect(out).toContain("THIS IS NOT PROOF THE PUBLISH FAILED");
      expect(out).toContain("the root launcher was NOT published");
    } finally {
      ws.cleanup();
    }
  }, 20_000);
});

// ── Qualification receipt gate (LCLI-578) and the report-download retry (LCLI-572) ────────────
//
// Every refusal below runs the REAL publish path, not --dry-run. --dry-run never calls
// `npm publish`, so "STUB PUBLISH is absent" would hold in a dry run whether or not the gate
// refused -- the assertion would be vacuous. On the real path a gate that failed to refuse reaches
// the stub publish, and the zeroed registry window makes that fail fast rather than hang.
// Each test also asserts the SPECIFIC reason, so that breaking one clause of the reader turns
// exactly its own tests red (mutation-tested in the LCLI-578 PR).
const REAL_RUN = { REGISTRY_WINDOW_SECONDS: "0", PROPAGATION_CUSHION_SECONDS: "0" };
const REFUSED = "refusing to publish (LCLI-578)";

describeOnPosix("scripts/publish-release.sh qualification receipt (LCLI-578)", () => {
  function refuses(mutate: ((r: Record<string, unknown>) => void) | null, reason: string | RegExp) {
    const ws = makeWorkspace();
    try {
      if (mutate === null) rmSync(ws.receiptFile);
      else ws.writeReceipt(mutate);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.stderr).toContain(REFUSED);
      if (typeof reason === "string") expect(r.stderr).toContain(reason);
      else expect(r.stderr).toMatch(reason);
      // Before any credential handling and before any registry write.
      expect(r.out).not.toContain("auth:");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).toBe(1);
      return r;
    } finally {
      ws.cleanup();
    }
  }

  test("the matching default receipt passes on the real path, so the refusals below are the gate's", () => {
    // The positive control for every refusal in this block: identical workspace, real path, and
    // it DOES reach the (stubbed) publish.
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.out).toContain(`receipt: QUALIFIED -- version ${VERSION}, run ${RUN_ID} and all 7 tarball sha256 match`);
      expect(r.out).toContain("STUB PUBLISH");
    } finally {
      ws.cleanup();
    }
  });

  test("no receipt: refuses, and the message carries gh's own error text", () => {
    const r = refuses(null, "NO QUALIFICATION RECEIPT");
    expect(r.stderr).toContain("gh: Not Found (HTTP 404)");
  });

  test("an unknown kind refuses", () => {
    refuses((r) => {
      r.kind = "opum.qualification-receipt.v2";
    }, 'kind is "opum.qualification-receipt.v2"');
  });

  test("a verdict other than QUALIFIED with no override refuses", () => {
    refuses((r) => {
      r.verdict = "NOT QUALIFIED";
    }, 'verdict is "NOT QUALIFIED", not "QUALIFIED"');
  });

  test("a version mismatch refuses", () => {
    refuses((r) => {
      r.version = "9.9.8";
    }, `version is "9.9.8", not "${VERSION}"`);
  });

  test("a releaseRunId mismatch refuses, whether written as a number or a string", () => {
    refuses(
      (r) => {
        r.releaseRunId = Number(RUN_ID) + 1;
      },
      `releaseRunId is ${Number(RUN_ID) + 1}, not ${RUN_ID}`,
    );
    refuses((r) => {
      r.releaseRunId = "4242424243";
    }, `releaseRunId is "4242424243", not ${RUN_ID}`);
  });

  test("the run id matches when written as a string, so the comparison is by value", () => {
    const ws = makeWorkspace();
    try {
      ws.writeReceipt((r) => {
        r.releaseRunId = RUN_ID;
      });
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("receipt: QUALIFIED (would proceed)");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("one tarball's sha256 wrong refuses, naming the tarball and both digests", () => {
    const bad = `opum-ai-context-linux-arm64-${VERSION}.tgz`;
    refuses(
      (r) => {
        (r.tarballs as Record<string, string>)[bad] = "0".repeat(64);
      },
      new RegExp(`sha256 MISMATCH for ${bad}: receipt says "0{64}", the file to be published is [0-9a-f]{64}`),
    );
  });

  test("a tarball key missing refuses (own-property lookup)", () => {
    const gone = `opum-ai-context-win32-x64-${VERSION}.tgz`;
    refuses((r) => {
      delete (r.tarballs as Record<string, string>)[gone];
    }, `tarballs has no entry for ${gone}`);
  });

  test("an extra tarball key refuses (set equality)", () => {
    const extra = `opum-ai-context-freebsd-x64-${VERSION}.tgz`;
    refuses((r) => {
      (r.tarballs as Record<string, string>)[extra] = "a".repeat(64);
    }, `tarballs names "${extra}", which this release does not publish`);
  });

  // ── TASK-126 fields, required at staging since LCLI-621 (the rule promotion applies too) ──────
  test("a receipt with no launcherVersion (pre-TASK-126) refuses", () => {
    refuses((r) => {
      delete r.launcherVersion;
    }, `launcherVersion is undefined, not ${VERSION}-rc.<N>`);
  });

  test("a malformed launcherVersion refuses", () => {
    refuses((r) => {
      r.launcherVersion = `${VERSION}-rc.01`;
    }, `launcherVersion is "${VERSION}-rc.01", not ${VERSION}-rc.<N>`);
  });

  test("a launcherVersion that is not this run's rc refuses", () => {
    refuses((r) => {
      r.launcherVersion = `${VERSION}-rc.7`;
    }, `launcherVersion is ${VERSION}-rc.7, but the artifact stages the launcher as ${LAUNCHER_RC}`);
  });

  test("a receipt with no launcherSubstitution refuses", () => {
    refuses((r) => {
      delete r.launcherSubstitution;
    }, "receipt has no launcherSubstitution");
  });

  test("a launcherSubstitution that is not MATCH refuses, and so does a MATCH listing mismatches", () => {
    refuses((r) => {
      (r.launcherSubstitution as Record<string, unknown>).verdict = "MISMATCH";
    }, 'launcherSubstitution.verdict is "MISMATCH", not "MATCH"');
    refuses((r) => {
      (r.launcherSubstitution as Record<string, unknown>).mismatches = ["package/README.md"];
    }, 'launcherSubstitution.verdict is "MATCH" but lists 1 mismatch(es)');
  });

  test("a finalTarball that is not the carried launcher's basename refuses", () => {
    refuses((r) => {
      const sub = r.launcherSubstitution as { finalTarball: { filename: string } };
      sub.finalTarball.filename = `final/${sub.finalTarball.filename}`;
    }, `launcherSubstitution.finalTarball.filename is "final/opum-ai-context-${VERSION}.tgz", not the basename`);
  });

  test("a finalTarball sha256 that is not the carried launcher's refuses", () => {
    refuses(
      (r) => {
        (r.launcherSubstitution as { finalTarball: { sha256: string } }).finalTarball.sha256 = "9".repeat(64);
      },
      `launcherSubstitution.finalTarball.sha256 is "${"9".repeat(64)}", the artifact's opum-ai-context-${VERSION}.tgz is`,
    );
  });

  test("an override waives the verdict but never the launcher substitution", () => {
    refuses((r) => {
      r.verdict = "NOT QUALIFIED";
      r.override = { by: "jdnewhouse", reason: "r", task: "LCLI-999", adr: "docs/adr/x.md@abc1234" };
      (r.launcherSubstitution as Record<string, unknown>).verdict = "MISMATCH";
    }, 'launcherSubstitution.verdict is "MISMATCH"');
  });

  test("the shell calls the shared pass-1 evaluator; it carries no receipt rule of its own", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain('node "$SCRIPT_DIR/pair-receipt.mjs" --check-release-receipt "$RECEIPT_FILE"');
    expect(script).toContain('--launcher-version "$LAUNCHER_VERSION"');
    // No inline checker survives: the kind string is the tell of one.
    expect(script).not.toContain('"opum.qualification-receipt.v1"');
    expect(script).not.toContain("receipt_check_js()");
  });

  test("a partial override refuses: each of by, reason, task and adr is required", () => {
    for (const blank of ["by", "reason", "task", "adr"]) {
      refuses((r) => {
        r.verdict = "NOT QUALIFIED";
        r.override = { by: "jdnewhouse", reason: "scale row unbound", task: "LCLI-999", adr: "docs/adr/x.md@abc1234" };
        (r.override as Record<string, string>)[blank] = "";
      }, `missing or empty: ${blank}`);
    }
  });

  test("a complete override on a NOT QUALIFIED receipt proceeds and is printed verbatim", () => {
    const ws = makeWorkspace();
    try {
      const override = {
        by: "jdnewhouse",
        reason: "scale row structurally unbound (TASK-107); 0 FAIL",
        task: "LCLI-999",
        adr: "docs/adr/harden-fleet-ci.md@9222079",
      };
      ws.writeReceipt((r) => {
        r.verdict = "NOT QUALIFIED";
        r.override = override;
      });
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain('!!! receipt verdict is "NOT QUALIFIED" -- proceeding ONLY on the override');
      expect(r.out).toContain(JSON.stringify(override, null, 2));
      expect(r.out).toContain("!!! receipt: OVERRIDE (would proceed on the override above)");
      expect(r.out).toContain("would    npm publish");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("no environment variable bypasses a missing receipt", () => {
    const ws = makeWorkspace();
    try {
      rmSync(ws.receiptFile);
      const bypasses = {
        SKIP_RECEIPT: "1",
        LORE_RECEIPT_OVERRIDE: "1",
        RECEIPT_OVERRIDE: "1",
        SKIP_QUALIFICATION: "1",
        SKIP_TOKEN_SHAPE_CHECK: "1",
        GH_HOST: "ghe.example.invalid",
        FORCE: "1",
      };
      const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, ...bypasses }, []);
      expect(r.stderr).toContain("NO QUALIFICATION RECEIPT");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).toBe(1);
    } finally {
      ws.cleanup();
    }
  });

  // The checker is `node scripts/pair-receipt.mjs --check-release-receipt` (LCLI-621; it was a
  // `node -e <heredoc>`). These two replace `node` on PATH with a shim that passes every call
  // through to the real node EXCEPT the receipt check (recognised by its flag), where it simulates a checker that exits 0 having said nothing -- what an
  // emptied heredoc produces -- or one that emits a warning on stderr before answering.
  function shimNode(ws: ReturnType<typeof makeWorkspace>) {
    const realNode = execFileSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).trim();
    writeFileSync(
      resolve(ws.bin, "node"),
      `#!/usr/bin/env bash
case "$*" in
  *--check-release-receipt*)
    [ "\${NODE_SHIM:-}" = silent ] && exit 0
    [ "\${NODE_SHIM:-}" = warn ] && echo "(node:4242) ExperimentalWarning: a stray line on stderr" >&2 ;;
esac
exec "${realNode}" "$@"
`,
    );
    chmodSync(resolve(ws.bin, "node"), 0o755);
  }

  test("a checker that exits 0 but says nothing REFUSES rather than falling through to publish", () => {
    const ws = makeWorkspace();
    try {
      shimNode(ws);
      ws.writeReceipt((r) => {
        r.verdict = "NOT QUALIFIED";
      });
      const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, NODE_SHIM: "silent" }, []);
      expect(r.stderr).toContain("unrecognised output from the receipt checker -- refusing to publish");
      expect(r.out).not.toContain("proceeding ONLY on the override");
      expect(r.out).not.toContain("STUB PUBLISH");
      expect(r.code).toBe(1);
    } finally {
      ws.cleanup();
    }
  });

  test("a line on the checker's stderr never becomes the verdict", () => {
    const ws = makeWorkspace();
    try {
      shimNode(ws);
      const r = runScript(ws, ws.root, ws.artifacts, { NODE_SHIM: "warn" });
      expect(r.out).toContain("receipt: QUALIFIED (would proceed)");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("--dry-run reports QUALIFIED for a matching receipt", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.out).toContain("receipt: QUALIFIED (would proceed)");
      expect(r.out).toContain("DRY RUN complete");
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });

  test("--dry-run reports a refusing receipt's reason and exits non-zero", () => {
    const ws = makeWorkspace();
    try {
      ws.writeReceipt((r) => {
        r.verdict = "NOT QUALIFIED";
      });
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.stderr).toContain(REFUSED);
      expect(r.stderr).toContain('verdict is "NOT QUALIFIED"');
      expect(r.out).not.toContain("would    npm publish");
      expect(r.code).toBe(1);
    } finally {
      ws.cleanup();
    }
  });
});

// ── Re-hash immediately before each publish (LCLI-586) ─────────────────────────────────────────
//
// The receipt gate hashes every tarball ONCE, before any publish. The root launcher is published
// last, behind the registry-visibility wait, so up to ~30 minutes later. These tests swap a
// tarball in $ARTIFACTS AFTER the gate and assert the script refuses before handing it to npm.
//
// The swap is done BY THE NPM STUB, which is what places it after the gate: the stub only runs
// once the receipt gate, the README gate and every earlier re-hash have passed. On the real path it
// fires inside the FIRST platform package's `npm publish`. On --dry-run no publish is ever called,
// so it fires inside the `npm view` that publish_one's own resumability check makes, which is the
// last external call before the re-hash.
//
// The default npm stub's `view` always misses, so on the real path the registry wait would time
// out and die BEFORE the root publish, and "the root was never published" would hold whether or
// not the re-hash exists. So this stub makes a package visible once its publish has run, the root
// genuinely reaches its pre-publish point, and the positive control below proves it publishes all
// seven when nothing is swapped.
describeOnPosix("scripts/publish-release.sh re-hash before publish (LCLI-586)", () => {
  const platformFile = (name: string) => `opum-ai-context-${name}-${VERSION}.tgz`;

  function swapStubNpm(ws: ReturnType<typeof makeWorkspace>, swap: { target: string; bytes: Buffer; on: string }) {
    const log = resolve(ws.root, "npm-calls.log");
    const state = resolve(ws.root, "npm-state");
    const replacement = resolve(ws.root, "replacement.bin");
    writeFileSync(log, "");
    mkdirSync(state, { recursive: true });
    writeFileSync(replacement, swap.bytes);
    // `on` is "publish:<basename>" (swap while that tarball is being published) or
    // "view-root-3" (swap on the third `npm view @opum-ai/context@<v> version`: the first is
    // report_state's, the second the pre-flight's `published` probe (LCLI-621 review), the third
    // publish_one's own `published` probe for the root, the last read before its re-hash). The count
    // is kept, and the dry-run case asserts it ends at exactly 3, so a read added anywhere before the
    // root's re-hash goes red rather than silently moving the swap earlier.
    writeFileSync(
      resolve(ws.bin, "npm"),
      `#!/usr/bin/env bash
set -uo pipefail
LOG="${log}"; STATE="${state}"; ON="${swap.on}"
safe() { printf '%s' "\${1//\\//_}"; }
do_swap() {
  [ -f "$STATE/swapped" ] && return 0
  cp "${replacement}" "${resolve(ws.artifacts, swap.target)}"
  touch "$STATE/swapped"
  echo "SWAPPED ${swap.target}" >> "$LOG"
}
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"; field="\${3:-}"
    case "$field" in dist-tags.*) name="$spec" ;; *) name="\${spec%@*}" ;; esac
    if [ "$ON" = "view-root-3" ] && [ "$name" = "@opum-ai/context" ] && [ "$field" = "version" ]; then
      n=$(( $(cat "$STATE/root-views" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/root-views"
      [ "$n" -eq 3 ] && do_swap
    fi
    [ -f "$STATE/published-$(safe "$name")" ] || ${NPM_404}
    echo "${VERSION}"; exit 0 ;;
  publish)
    tarball="$2"; base="$(basename "$tarball")"
    [ "$ON" = "publish:$base" ] && do_swap
    stripped="\${base%-${VERSION}.tgz}"; stripped="\${stripped%-${VERSION}-rc.*}"; name="@opum-ai/\${stripped#opum-ai-}"
    echo "PUBLISH $base" >> "$LOG"
    touch "$STATE/published-$(safe "$name")"
    echo "STUB PUBLISH $tarball"; exit 0 ;;
  *) exit 0 ;;
esac
`,
    );
    chmodSync(resolve(ws.bin, "npm"), 0o755);
    // The real path ends with an npx install smoke; it must never reach the network.
    writeFileSync(resolve(ws.bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(resolve(ws.bin, "npx"), 0o755);
    const rootViews = resolve(state, "root-views");
    return {
      published: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
      rootViews: () => (existsSync(rootViews) ? Number(readFileSync(rootViews, "utf8").trim()) : 0),
    };
  }

  // Different BYTES, same tar stream: re-gzip at another level. Still a valid tgz, so nothing
  // that reads it with tar can tell, which is the case the re-hash exists for.
  function regzippedRoot(ws: ReturnType<typeof makeWorkspace>) {
    const original = readFileSync(resolve(ws.root, "npm-packages", ws.rootTarball));
    const swapped = gzipSync(gunzipSync(original), { level: 1 });
    return { original, swapped };
  }

  test("positive control: with nothing swapped the real path re-hashes and publishes all seven", () => {
    const ws = makeWorkspace();
    try {
      const npm = swapStubNpm(ws, { target: ws.rootTarball, bytes: Buffer.from("unused"), on: "never" });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      expect(npm.published()).toEqual([
        ...PLATFORMS.map((p) => `PUBLISH ${platformFile(p)}`),
        `PUBLISH ${ws.rootTarball}`,
      ]);
      expect(r.out.match(/^ {2}rehash {3}\S+ matches the receipt \([0-9a-f]{64}\)$/gm)?.length).toBe(7);
      expect(r.out).toContain(`rehash   ${ws.rootTarball} matches the receipt`);
    } finally {
      ws.cleanup();
    }
  });

  test("ROOT SWAP: a root launcher swapped after the gate is refused and never published", () => {
    const ws = makeWorkspace();
    try {
      const { original, swapped } = regzippedRoot(ws);
      expect(sha256(swapped)).not.toBe(sha256(original));
      // The replacement is a valid gzip of the identical tar stream.
      expect(gunzipSync(swapped).equals(gunzipSync(original))).toBe(true);
      const npm = swapStubNpm(ws, {
        target: ws.rootTarball,
        bytes: swapped,
        on: `publish:${platformFile("darwin-arm64")}`,
      });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);

      expect(r.code).toBe(1);
      // The swap happened after BOTH earlier gates had passed on the original bytes...
      const qualified = r.out.indexOf("receipt: QUALIFIED");
      const readmeGate = r.out.indexOf("checking the packed README's version assertions");
      const firstPublish = r.out.indexOf("STUB PUBLISH");
      expect(qualified).toBeGreaterThanOrEqual(0);
      expect(readmeGate).toBeGreaterThan(qualified);
      expect(firstPublish).toBeGreaterThan(readmeGate);
      expect(npm.published()[0]).toBe(`SWAPPED ${ws.rootTarball}`);
      // ...every platform package was published, the registry gate was passed, so the root
      // really reached its pre-publish point...
      expect(npm.published().slice(1)).toEqual(PLATFORMS.map((p) => `PUBLISH ${platformFile(p)}`));
      expect(r.out).toContain("gating the root launcher on registry visibility");
      // ...and it was refused there, not published.
      expect(r.out).not.toContain(`STUB PUBLISH ${resolve(ws.artifacts, ws.rootTarball)}`);
      expect(npm.published()).not.toContain(`PUBLISH ${ws.rootTarball}`);
      expect(r.stderr).toContain(
        `${ws.rootTarball} CHANGED AFTER THE QUALIFICATION GATE -- refusing to publish it (LCLI-586)`,
      );
      expect(r.stderr).toContain(`receipt sha256        : ${sha256(original)}`);
      expect(r.stderr).toContain(`sha256 before publish : ${sha256(swapped)}`);
      expect(r.stderr).toContain("The bytes changed after the\ngate and before npm publish");
    } finally {
      ws.cleanup();
    }
  });

  test("PLATFORM SWAP: a later platform tarball swapped while an earlier one publishes is refused", () => {
    const ws = makeWorkspace();
    try {
      const target = platformFile("linux-arm64");
      const original = readFileSync(resolve(ws.root, "npm-packages", target));
      const swapped = Buffer.from("a different linux-arm64 tarball\n");
      const npm = swapStubNpm(ws, { target, bytes: swapped, on: `publish:${platformFile("darwin-arm64")}` });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);

      expect(r.code).toBe(1);
      // The two before it went out; it and everything after it did not.
      expect(npm.published()).toEqual([
        `SWAPPED ${target}`,
        `PUBLISH ${platformFile("darwin-arm64")}`,
        `PUBLISH ${platformFile("darwin-x64")}`,
      ]);
      expect(r.out).not.toContain(`STUB PUBLISH ${resolve(ws.artifacts, target)}`);
      expect(r.stderr).toContain(`${target} CHANGED AFTER THE QUALIFICATION GATE`);
      expect(r.stderr).toContain(`receipt sha256        : ${sha256(original)}`);
      expect(r.stderr).toContain(`sha256 before publish : ${sha256(swapped)}`);
    } finally {
      ws.cleanup();
    }
  });

  test("DRY-RUN: the rehearsal runs the same re-hash and refuses a swapped root before 'would npm publish'", () => {
    const ws = makeWorkspace();
    try {
      const { original, swapped } = regzippedRoot(ws);
      const npm = swapStubNpm(ws, { target: ws.rootTarball, bytes: swapped, on: "view-root-3" });
      const r = runScript(ws, ws.root, ws.artifacts);

      expect(r.code).toBe(1);
      expect(npm.published()).toEqual([`SWAPPED ${ws.rootTarball}`]);
      // Exactly three root reads, so the swap fired on publish_one's, the last before the re-hash.
      expect(npm.rootViews()).toBe(3);
      // All six platform rehearsals re-hashed and passed; the root's did not.
      for (const p of PLATFORMS) {
        expect(r.out).toContain(`rehash   ${platformFile(p)} matches the receipt`);
        expect(r.out).toContain(`would    npm publish ${resolve(ws.artifacts, platformFile(p))}`);
      }
      expect(r.out).not.toContain(`would    npm publish ${resolve(ws.artifacts, ws.rootTarball)}`);
      expect(r.out).not.toContain("DRY RUN complete");
      expect(r.stderr).toContain(`${ws.rootTarball} CHANGED AFTER THE QUALIFICATION GATE`);
      expect(r.stderr).toContain(`receipt sha256        : ${sha256(original)}`);
      expect(r.stderr).toContain(`sha256 before publish : ${sha256(swapped)}`);
    } finally {
      ws.cleanup();
    }
  });

  // Ctrl-C / TERM MUST STOP THE SCRIPT (LCLI-586 review). A trap on INT or TERM replaces the
  // default kill, so a handler that only cleans up let bash carry on. On the token path that was
  // already true on dev: Ctrl-C during the registry wait deleted the private npmrc and then
  // published the root launcher through ~/.npmrc. This PR installed the same trap on the ~/.npmrc
  // path too. The stub `sleep` is the propagation cushion, the last wait before the root's publish.
  // It signals the script ($PPID), then itself, the way Ctrl-C reaches the whole foreground process
  // group. Every platform package is already published by then, so "root never published" is
  // measured at the one point where it could still go wrong.
  const TOKEN = `npm_${"a".repeat(36)}`;
  for (const [signal, code, auth] of [
    ["INT", 130, "~/.npmrc fallback"],
    ["INT", 130, "NPM_TOKEN"],
    ["TERM", 143, "~/.npmrc fallback"],
  ] as const) {
    test(`SIG${signal} during the propagation cushion exits ${code} and never publishes the root (${auth})`, () => {
      const ws = makeWorkspace();
      try {
        const npm = swapStubNpm(ws, { target: ws.rootTarball, bytes: Buffer.from("unused"), on: "never" });
        const signalled = resolve(ws.root, "signalled");
        writeFileSync(
          resolve(ws.bin, "sleep"),
          `#!/usr/bin/env bash\necho "$PPID" > "${signalled}"\nkill -${signal} "$PPID"\nkill -${signal} $$\nexit 0\n`,
        );
        chmodSync(resolve(ws.bin, "sleep"), 0o755);
        const env: Record<string, string> = { ...REAL_RUN };
        if (auth === "NPM_TOKEN") env.NPM_TOKEN = TOKEN;
        const r = runScript(ws, ws.root, ws.artifacts, env, []);

        // The stub really fired, inside the cushion, after every platform package went out.
        expect(existsSync(signalled)).toBe(true);
        expect(r.out).toContain("propagation cushion: waiting");
        expect(r.out).toContain(auth === "NPM_TOKEN" ? "source: NPM_TOKEN" : "falling back to ~/.npmrc");
        expect(npm.published()).toEqual(PLATFORMS.map((p) => `PUBLISH ${platformFile(p)}`));
        // And the script stopped there.
        expect(r.code).toBe(code);
        expect(r.out).not.toContain(`rehash   ${ws.rootTarball}`);
        expect(r.out).not.toContain(`STUB PUBLISH ${resolve(ws.artifacts, ws.rootTarball)}`);
      } finally {
        ws.cleanup();
      }
    });
  }

  // THE CASE THE REVIEW MEASURED PUBLISHING. A signal in the cushion (above) is already stopped
  // under the old trap, but only by luck: cleanup deletes the kept receipt, so the root's re-check
  // then fails closed with exit 1. A signal landing AFTER the re-check has read the receipt value
  // is different. The old handler ran, deleted the files, returned, and the compare and
  // `npm publish` went ahead. Here a stub `shasum` fires on the root's re-hash, and only after the
  // last platform package is published. It sends INT to the SCRIPT alone, as `kill -INT <pid>` from
  // another terminal would. shasum runs inside `$(shasum | awk)`, so the script is its parent's
  // parent.
  for (const auth of ["~/.npmrc fallback", "NPM_TOKEN"] as const) {
    test(`SIGINT during the root's own re-hash exits 130 and never publishes the root (${auth})`, () => {
      const ws = makeWorkspace();
      try {
        const npm = swapStubNpm(ws, { target: ws.rootTarball, bytes: Buffer.from("unused"), on: "never" });
        const realShasum = execFileSync("bash", ["-c", "command -v shasum"], { encoding: "utf8" }).trim();
        const state = resolve(ws.root, "npm-state");
        const signalled = resolve(ws.root, "signalled");
        writeFileSync(
          resolve(ws.bin, "shasum"),
          `#!/usr/bin/env bash
if [ -f "${state}/published-@opum-ai_context-win32-x64" ] && [ "\${@: -1}" = "${resolve(ws.artifacts, ws.rootTarball)}" ] \\
   && [ ! -f "${signalled}" ]; then
  script="$(ps -o ppid= -p "$PPID" | tr -d ' ')"
  ps -o command= -p "$script" > "${signalled}"
  kill -INT "$script"
fi
exec "${realShasum}" "$@"
`,
        );
        chmodSync(resolve(ws.bin, "shasum"), 0o755);
        const env: Record<string, string> = { ...REAL_RUN };
        if (auth === "NPM_TOKEN") env.NPM_TOKEN = TOKEN;
        const r = runScript(ws, ws.root, ws.artifacts, env, []);

        // The signal really went to the script, during the root's re-check.
        expect(readFileSync(signalled, "utf8")).toContain("publish-release.sh");
        expect(npm.published()).toEqual(PLATFORMS.map((p) => `PUBLISH ${platformFile(p)}`));
        expect(r.code).toBe(130);
        expect(r.out).not.toContain(`STUB PUBLISH ${resolve(ws.artifacts, ws.rootTarball)}`);
      } finally {
        ws.cleanup();
      }
    });
  }

  // The re-check's reader is `node -e <script>` with the kept receipt's path and the tarball name
  // as its last two arguments. This shim passes every other node call straight through. For the
  // ROOT's re-check it either deletes the root's entry from the kept receipt and then runs the
  // REAL reader, so the reader's own refusal text is what the script quotes ("strip"), or
  // simulates a reader that exits 0 having printed nothing ("silent"). It logs the receipt path so
  // the test can confirm the EXIT trap removed the kept file.
  function shimRecheckNode(ws: ReturnType<typeof makeWorkspace>) {
    const realNode = execFileSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).trim();
    const seen = resolve(ws.root, "receipt-paths.log");
    writeFileSync(seen, "");
    writeFileSync(
      resolve(ws.bin, "node"),
      `#!/usr/bin/env bash
case "$*" in
  *"receipt tarballs has no entry for"*)
    file="\${@: -2:1}"; name="\${@: -1}"
    echo "$file" >> "${seen}"
    if [ "$name" = "${ws.rootTarball}" ]; then
      [ "\${RECHECK_SHIM:-}" = silent ] && exit 0
      if [ "\${RECHECK_SHIM:-}" = strip ]; then
        "${realNode}" -e 'const fs=require("fs");const [f,n]=process.argv.slice(1);const r=JSON.parse(fs.readFileSync(f,"utf8"));delete r.tarballs[n];fs.writeFileSync(f,JSON.stringify(r))' "$file" "$name"
      fi
    fi ;;
esac
exec "${realNode}" "$@"
`,
    );
    chmodSync(resolve(ws.bin, "node"), 0o755);
    return { receiptPaths: () => [...new Set(readFileSync(seen, "utf8").split("\n").filter(Boolean))] };
  }

  for (const [mode, reason] of [
    ["strip", `receipt tarballs has no entry for opum-ai-context-${LAUNCHER_RC}.tgz`],
    ["silent", "The reader said:\n    (nothing)"],
  ] as const) {
    test(`a receipt value that cannot be read (${mode}) refuses before the root publish, and the kept receipt is removed on exit`, () => {
      const ws = makeWorkspace();
      try {
        const npm = swapStubNpm(ws, { target: ws.rootTarball, bytes: Buffer.from("unused"), on: "never" });
        const shim = shimRecheckNode(ws);
        const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, RECHECK_SHIM: mode }, []);

        expect(r.code).toBe(1);
        expect(npm.published()).toEqual(PLATFORMS.map((p) => `PUBLISH ${platformFile(p)}`));
        expect(r.stderr).toContain(`cannot read the qualification receipt's sha256 for ${ws.rootTarball}`);
        expect(r.stderr).toContain(reason);
        // One kept receipt, read by all seven re-checks, and gone once the script exited.
        const paths = shim.receiptPaths();
        expect(paths.length).toBe(1);
        expect(existsSync(paths[0] as string)).toBe(false);
      } finally {
        ws.cleanup();
      }
    });
  }
});

describeOnPosix("scripts/publish-release.sh qualification-report download (LCLI-572)", () => {
  test("a download failing on both attempts puts gh's own error text in the die message", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts, { GH_FAIL_PATTERN: "1", REPORT_RETRY_DELAY_SECONDS: "0" });
      // In the ERROR itself, after its first line -- not merely somewhere in the output.
      expect(r.stderr).toMatch(
        /ERROR: could not download the qualification reports for run \d+ \(2 attempts\)\. gh said:\n\s+stub gh: error downloading ladybug-package-qualification artifacts: HTTP 502 Bad Gateway \(attempt 2\)/,
      );
      expect(r.out).toContain("attempt 1 of 2");
      // Bounded: exactly one retry.
      expect(ws.patternAttempts()).toBe(2);
      expect(r.out).not.toContain("independently verified");
      expect(r.code).toBe(1);
    } finally {
      ws.cleanup();
    }
  });

  test("a download that fails once and then succeeds proceeds", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts, { GH_FAIL_PATTERN_ONCE: "1", REPORT_RETRY_DELAY_SECONDS: "0" });
      expect(r.out).toContain("HTTP 502 Bad Gateway (attempt 1)");
      expect(r.out).toContain("retrying once");
      expect(r.out).toContain("6/6 platform tarballs match the digests CI recorded");
      // Attempt 1 left a stale report behind; the retry must not have seen it.
      expect(r.out).not.toContain("AMBIGUOUS");
      expect(r.out).not.toContain("DIGEST MISMATCH");
      expect(ws.patternAttempts()).toBe(2);
      expect(r.code).toBe(0);
    } finally {
      ws.cleanup();
    }
  });
});

// ── The closing checklist is operator-facing REPORTING, and reporting is the half that lies ────
//
// Step 1a of this checklist shipped a command that matched nothing: it grepped for
// `Status: .* released`, which does not occur in the README the generator produces because the
// region markers split the literal. The workflow's copy of that same mistake had already been
// fixed. This copy survived because `--dry-run` exits long before the checklist is ever printed,
// so no test could reach it — the assertion had no way to be run, which is not the same as being
// right. `--print-checklist` exists to close that, and these tests are why it exists.
describeOnPosix("the closing checklist", () => {
  const checklist = (version: string) =>
    execFileSync("bash", [SCRIPT, version, RUN_ID, "--print-checklist"], { encoding: "utf8" });

  // LCLI-618 AC1. This script STAGES; it does not release. The README read-back, the GitHub Release,
  // the "lore is live" notices, the marketplace handshake and the release-truth record all follow the
  // final latest publish, and scripts/promote-latest.mjs prints them (its post-latest checklist,
  // pinned in test/promote-latest.test.ts). Step 1a's README read-back lived here and was pinned
  // here; the premise that made it re-run the generator rather than grep is now pinned in
  // test/readme-readback.test.ts, beside the script that does the reading.
  test("it carries ONLY the steps before the final latest publish, and points at promote-latest.mjs for the rest", () => {
    const out = checklist(VERSION);
    expect(out).toContain("STAGED IS NOT RELEASED. Only these steps apply before the final latest publish");
    // 1: opum-e2e is told, with the Release run id it binds the pair receipt to.
    expect(out).toContain(`Tell opum-e2e the staged pair is ready for qualification: lore ${VERSION}`);
    expect(out).toContain(`from Release run ${RUN_ID}, with quest ${VERSION}`);
    expect(out).toContain(`receipts/pair/${VERSION}.json`);
    // 2 and 3: the dry run, then the promotion.
    expect(out).toContain(`--version ${VERSION} --release-run ${RUN_ID} --without-alias --dry-run`);
    expect(out).toContain(`--version ${VERSION} --release-run ${RUN_ID} --without-alias --promote`);
    // The rest is promote-latest.mjs's, and the runbook items it cites.
    expect(out).toContain("belongs to scripts/promote-latest.mjs, which prints the rest as its");
    expect(out).toContain("post-latest checklist when --promote finishes (runbook section 3, items 7 and 8)");
    // None of the post-latest steps. Positive control for the negatives: the text is the checklist.
    expect(out).toContain(`PUBLISHED ${VERSION}`);
    for (const absent of [
      /readme/i,
      /gh release/i,
      /GitHub Release/i,
      /opum-marketplace/i,
      /is live/i,
      /skills/i,
      /release-truth/i,
    ])
      expect(out).not.toMatch(absent);
  });

  test("the runbook items it cites say what it says they do", () => {
    const runbook = readFileSync(resolve(import.meta.dir, "..", "docs", "runbooks", "release-publishing.md"), "utf8");
    const section = runbook.slice(runbook.indexOf("### 3. Cut a release"), runbook.indexOf("### 4. "));
    const item = (n: number) => {
      const start = section.search(new RegExp(`^${n}\\. `, "m"));
      const rest = section.slice(start + 1);
      const end = rest.search(/^\d+\. /m);
      return end === -1 ? rest : rest.slice(0, end);
    };
    expect(item(7)).toContain("**Move `latest`, after the pair receipt and after quest");
    expect(item(8)).toContain("**After `latest` moves: the post-latest checklist (LCLI-618).**");
  });

  test("nothing is left unexpanded — a shell artifact in an instruction is a broken instruction", () => {
    const out = checklist(VERSION);
    expect(out).not.toContain("${ROOT_PKG");
    expect(out).not.toContain("${LAUNCHER_VERSION");
    expect(out).not.toContain("\\$");
    expect(out).not.toContain("$VERSION");
    expect(out).not.toContain("$RUN_ID");
  });

  test("no version is hardcoded — LCLI-483 shipped a checklist naming v0.3.5 for months", () => {
    const a = checklist("9.9.9");
    const b = checklist("8.8.8");
    expect(a).toContain("PUBLISHED 9.9.9");
    expect(b).toContain("PUBLISHED 8.8.8");
    // Substituting the version back must make the two identical: any surviving difference is a
    // number that came from somewhere other than the argument.
    expect(a.replaceAll("9.9.9", "<V>")).toBe(b.replaceAll("8.8.8", "<V>"));
  });

  test("--print-checklist touches nothing: no artifacts, no network, no registry", () => {
    // It runs before the artifact resolution and every npm/gh call, so it must succeed with no
    // stubs on PATH at all. If this ever needs a stub, the flag has stopped being inert.
    const out = execFileSync("bash", [SCRIPT, VERSION, RUN_ID, "--print-checklist"], {
      encoding: "utf8",
      env: { ...process.env, PATH: "/usr/bin:/bin" },
    });
    expect(out).toContain("PUBLISHED");
  });
});

// ── Constitution Article 3: version parity (clause 6) and release-candidate staging (clause 5) ──
//
// LCLI-613. Two properties, each proven on the script's real behaviour rather than on its text:
//
//   - PARITY RUNS FIRST. Every refusal below asserts the artifact directory was never even
//     created, so "before any digest, receipt or credential step" is measured, not read off the
//     line order. Each read-failure class is its own case, on the real path AND the dry run.
//   - NOTHING WRITES `latest`. A recording npm stub logs every argv the script hands to npm, and
//     applies a publish with no --tag the way npm does, to `latest`. So a publish that lost its
//     --tag is caught twice: by its argv, and by a `latest` the registry state should never hold.
describeOnPosix("scripts/publish-release.sh version parity (LCLI-613, Article 3 clause 6)", () => {
  const PARITY_REFUSED = "lore/quest VERSION PARITY refused";

  function parityRefuses(
    setup: (ws: ReturnType<typeof makeWorkspace>) => void,
    reason: string,
    flags: string[],
    extraEnv: Record<string, string> = {},
  ) {
    const ws = makeWorkspace();
    try {
      setup(ws);
      const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, ...extraEnv }, flags);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(PARITY_REFUSED);
      expect(r.stderr).toContain(reason);
      expect(r.stderr).toContain("Article 3");
      // Before anything else: no artifact directory, no download, no receipt, no credential.
      expect(existsSync(ws.artifacts)).toBe(false);
      expect(r.out).not.toContain("npm-packages");
      expect(r.out).not.toContain("reading the qualification receipt");
      expect(r.out).not.toContain("auth:");
      expect(r.out).not.toContain("STUB PUBLISH");
      return r;
    } finally {
      ws.cleanup();
    }
  }

  test("a match passes, names both versions and both refs, and is the FIRST thing the script does", () => {
    const ws = makeWorkspace();
    try {
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.code).toBe(0);
      const parity = r.out.indexOf(
        `lore ${VERSION} (the version publish-release.sh is publishing) and quest ${VERSION} (opum-ai/opum-tasks@dev:package.json) are one version (Article 3.6).`,
      );
      expect(parity).toBeGreaterThanOrEqual(0);
      expect(parity).toBeLessThan(r.out.indexOf("artifact directory is empty"));
    } finally {
      ws.cleanup();
    }
  });

  for (const flags of [["--dry-run"], []]) {
    const mode = flags.length ? "dry run" : "real run";

    test(`${mode}: a version mismatch refuses, naming both versions, both refs and the clause`, () => {
      parityRefuses(
        (ws) => ws.writeQuestManifest({ name: "@opum-ai/tasks", version: "9.9.8" }),
        `lore is ${VERSION} (the version publish-release.sh is publishing) but quest is 9.9.8 (opum-ai/opum-tasks@dev:package.json); Article 3.6: lore and quest publish at one version, or not at all`,
        flags,
      );
    });

    test(`${mode}: a package.json naming another package refuses`, () => {
      parityRefuses(
        (ws) => ws.writeQuestManifest({ name: "@opum-ai/context", version: VERSION }),
        'names package "@opum-ai/context", not @opum-ai/tasks',
        flags,
      );
    });

    test(`${mode}: a package.json with no version refuses`, () => {
      parityRefuses((ws) => ws.writeQuestManifest({ name: "@opum-ai/tasks" }), "carries no version", flags);
    });

    test(`${mode}: a malformed package.json refuses`, () => {
      parityRefuses(
        (ws) => ws.writeQuestManifest("{ this is not json"),
        "quest's version could not be read from opum-ai/opum-tasks@dev:package.json",
        flags,
      );
    });

    test(`${mode}: a 404 refuses, quoting gh's own error`, () => {
      parityRefuses((ws) => rmSync(ws.questManifestFile), "Not Found (HTTP 404)", flags);
    });

    test(`${mode}: a gh failure with no answer at all (network, auth) refuses`, () => {
      parityRefuses(() => {}, "quest's version could not be read", flags, { GH_FAIL_API: "1" });
    });
  }

  test("no environment variable bypasses a mismatch", () => {
    parityRefuses(
      (ws) => ws.writeQuestManifest({ name: "@opum-ai/tasks", version: "9.9.8" }),
      "but quest is 9.9.8",
      ["--dry-run"],
      {
        SKIP_VERSION_PARITY: "1",
        LORE_SKIP_VERSION_PARITY: "1",
        VERSION_PARITY: "off",
        SKIP_TOKEN_SHAPE_CHECK: "1",
        GH_HOST: "evil.example",
      },
    );
  });

  test("--verify-only is exempt: it writes nothing, and must answer with GitHub unreachable", () => {
    const ws = makeWorkspace();
    try {
      rmSync(ws.questManifestFile);
      const r = runScript(ws, ws.root, resolve(ws.root, "absent"), { GH_FAIL_API: "1", GH_FAIL_ALL: "1" }, [
        "--verify-only",
      ]);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("version parity");
      expect(r.out).toContain("registry state for");
    } finally {
      ws.cleanup();
    }
  });
});

describeOnPosix("scripts/publish-release.sh stages under release-candidate only (LCLI-613, Article 3 clause 5)", () => {
  /**
   * An npm that records every argv and keeps registry state as marker files. A publish with no
   * --tag lands on `latest`, as npm's does, so the state is a second witness beside the argv.
   * `preexisting` names packages already published before this run, with the release-candidate
   * value each carries (null: none), to drive the resume path.
   */
  function recordingNpm(ws: ReturnType<typeof makeWorkspace>, preexisting: Record<string, string | null> = {}) {
    const log = resolve(ws.root, "npm-argv.log");
    const state = resolve(ws.root, "npm-state");
    writeFileSync(log, "");
    mkdirSync(state, { recursive: true });
    const safe = (name: string) => name.replaceAll("/", "_");
    for (const [name, rc] of Object.entries(preexisting)) {
      writeFileSync(resolve(state, `published-${safe(name)}`), "");
      if (rc !== null) writeFileSync(resolve(state, `tag-${safe(name)}-release-candidate`), rc);
      // A resume: the registry holds exactly this run's bytes (LCLI-621 review), so the skip is one.
      const file =
        name === "@opum-ai/context"
          ? ws.rootTarball
          : `opum-ai-context-${name.slice("@opum-ai/context-".length)}-${VERSION}.tgz`;
      writeFileSync(resolve(state, `integrity-${safe(name)}`), integrity(readFileSync(resolve(ws.source, file))));
    }
    writeFileSync(
      resolve(ws.bin, "npm"),
      `#!/usr/bin/env bash
set -uo pipefail
LOG="${log}"; STATE="${state}"
safe() { printf '%s' "\${1//\\//_}"; }
{ printf 'ARGV'; for a in "$@"; do printf ' %s' "$a"; done; printf '\\n'; } >> "$LOG"
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"; field="\${3:-}"
    case "$field" in
      dist-tags.*) f="$STATE/tag-$(safe "$spec")-\${field#dist-tags.}"; [ -f "$f" ] && cat "$f"; exit 0 ;;
      dist.integrity) cat "$STATE/integrity-$(safe "\${spec%@*}")" 2>/dev/null; exit 0 ;;
      *) [ -f "$STATE/published-$(safe "\${spec%@*}")" ] || ${NPM_404}; echo "${VERSION}"; exit 0 ;;
    esac ;;
  publish)
    tarball="$2"; shift 2; tag="latest"
    while [ "$#" -gt 0 ]; do case "$1" in --tag) tag="$2"; shift 2 ;; *) shift ;; esac; done
    base="$(basename "$tarball")"; stripped="\${base%-${VERSION}.tgz}"; stripped="\${stripped%-${VERSION}-rc.*}"; name="@opum-ai/\${stripped#opum-ai-}"
    version="\${base#"$stripped"-}"; version="\${version%.tgz}"
    touch "$STATE/published-$(safe "$name")"
    printf '%s' "$version" > "$STATE/tag-$(safe "$name")-$tag"
    echo "STUB PUBLISH $tarball"; exit 0 ;;
  dist-tag)
    [ "\${2:-}" = add ] || exit 1
    spec="$3"; printf '%s' "\${spec##*@}" > "$STATE/tag-$(safe "\${spec%@*}")-$4"; exit 0 ;;
  *) exit 0 ;;
esac
`,
    );
    chmodSync(resolve(ws.bin, "npm"), 0o755);
    const npxLog = resolve(ws.root, "npx-argv.log");
    writeFileSync(resolve(ws.bin, "npx"), `#!/usr/bin/env bash\necho "$*" >> "${npxLog}"\nexit 0\n`);
    chmodSync(resolve(ws.bin, "npx"), 0o755);
    const argv = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.slice("ARGV ".length));
    const tag = (name: string, t: string) => {
      const f = resolve(state, `tag-${safe(name)}-${t}`);
      return existsSync(f) ? readFileSync(f, "utf8") : null;
    };
    return { argv, tag, npx: () => (existsSync(npxLog) ? readFileSync(npxLog, "utf8") : "") };
  }

  const ALL = [...PLATFORMS.map((p) => `@opum-ai/context-${p}`), "@opum-ai/context"];
  const writes = (argv: string[]) => argv.filter((a) => a.startsWith("publish ") || a.startsWith("dist-tag "));

  test("every npm publish carries --tag release-candidate, and no argv this script builds writes latest", () => {
    const ws = makeWorkspace();
    try {
      const npm = recordingNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      const publishes = npm.argv().filter((a) => a.startsWith("publish "));
      expect(publishes).toEqual([
        ...PLATFORMS.map(
          (p) => `publish ${resolve(ws.artifacts, `opum-ai-context-${p}-${VERSION}.tgz`)} --tag release-candidate`,
        ),
        `publish ${resolve(ws.artifacts, ws.rootTarball)} --tag release-candidate`,
      ]);
      // No write of any kind names latest: not a publish, not a dist-tag.
      for (const w of writes(npm.argv())) expect(w.split(" ")).not.toContain("latest");
      // And the registry agrees: release-candidate on all seven (X-rc.N on the launcher, X on the
      // platforms), latest on none.
      for (const name of ALL) {
        expect(npm.tag(name, "release-candidate")).toBe(name === "@opum-ai/context" ? LAUNCHER_RC : VERSION);
        expect(npm.tag(name, "latest")).toBeNull();
      }
      // The carried X launcher is never handed to npm at all.
      expect(npm.argv().join("\n")).not.toContain(ws.finalTarball);
      expect(r.out).toContain("'latest' is NOT moved here");
      expect(r.out).not.toContain("moving 'latest'");
    } finally {
      ws.cleanup();
    }
  });

  test("a resumed run points release-candidate at the version for SKIPPED packages only, never latest", () => {
    const ws = makeWorkspace();
    try {
      // darwin-arm64 went out on an earlier attempt that left release-candidate on an older
      // version; darwin-x64 went out already tagged. Only the first needs the repair.
      const npm = recordingNpm(ws, {
        "@opum-ai/context-darwin-arm64": "9.9.8",
        "@opum-ai/context-darwin-x64": VERSION,
      });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      expect(npm.argv().filter((a) => a.startsWith("publish ")).length).toBe(5);
      expect(npm.argv().filter((a) => a.startsWith("dist-tag "))).toEqual([
        `dist-tag add @opum-ai/context-darwin-arm64@${VERSION} release-candidate`,
      ]);
      for (const w of writes(npm.argv())) expect(w.split(" ")).not.toContain("latest");
      for (const name of ALL)
        expect(npm.tag(name, "release-candidate")).toBe(name === "@opum-ai/context" ? LAUNCHER_RC : VERSION);
    } finally {
      ws.cleanup();
    }
  });

  test("the dry run prints each publish's full argv, tag included, and writes nothing", () => {
    const ws = makeWorkspace();
    try {
      const npm = recordingNpm(ws, { "@opum-ai/context-linux-x64": "9.9.8" });
      const r = runScript(ws, ws.root, ws.artifacts);
      expect(r.code).toBe(0);
      for (const p of PLATFORMS.filter((p) => p !== "linux-x64"))
        expect(r.out).toContain(
          `would    npm publish ${resolve(ws.artifacts, `opum-ai-context-${p}-${VERSION}.tgz`)} --tag release-candidate\n`,
        );
      expect(r.out).toContain(
        `would    npm publish ${resolve(ws.artifacts, ws.rootTarball)} --tag release-candidate\n`,
      );
      expect(r.out).toContain(`would    npm dist-tag add @opum-ai/context-linux-x64@${VERSION} release-candidate`);
      expect(writes(npm.argv())).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("the install smoke asks for the exact version, never the bare name that resolves latest", () => {
    const ws = makeWorkspace();
    try {
      const npm = recordingNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      // The staged launcher is X-rc.N (LCLI-621), so that is the exact version smoked.
      expect(npm.npx().trim()).toBe(`--yes @opum-ai/context@${LAUNCHER_RC} --version`);
    } finally {
      ws.cleanup();
    }
  });

  test("the closing checklist says staged is not released and names the latest move", () => {
    const out = execFileSync("bash", [SCRIPT, VERSION, RUN_ID, "--print-checklist"], { encoding: "utf8" });
    expect(out).toContain(`PUBLISHED ${VERSION} under the release-candidate dist-tag. latest has NOT moved.`);
    expect(out).toContain(
      `node scripts/promote-latest.mjs --record <file> --version ${VERSION} --release-run ${RUN_ID} --without-alias --promote`,
    );
  });

  // LCLI-621: a string match cannot tell whether the printed command still PARSES -- the pin above
  // stayed green while the command it names exited 2 on a missing --release-run. So each printed
  // promote command is run through the real promote-latest.mjs main() with a stubbed runner. A
  // parser refusal throws; an accepted argv starts reading, and the stub proves the reads are for
  // this version's tag and THIS run id before refusing the first one that matters.
  test("each promote command the checklist prints is accepted by promote-latest.mjs's parser, for this run", async () => {
    const { main } = await import("../scripts/promote-latest.mjs");
    const out = execFileSync("bash", [SCRIPT, VERSION, RUN_ID, "--print-checklist"], { encoding: "utf8" });
    const commands = out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("node scripts/promote-latest.mjs "));
    // Positive control: both the dry run and the real move are printed.
    expect(commands.map((c) => c.split(" ").at(-1))).toEqual(["--dry-run", "--promote"]);
    const dir = mkdtempSync(resolve(tmpdir(), "lore-checklist-argv-"));
    try {
      for (const command of commands) {
        const argv = command
          .split(/\s+/)
          .slice(2)
          .map((word) => (word === "<file>" ? resolve(dir, "record.json") : word));
        const calls: string[] = [];
        const err: string[] = [];
        const code = await main(argv, {
          run: async (cmd: string, args: string[]) => {
            const line = [cmd, ...args].join(" ");
            calls.push(line);
            if (line.endsWith(`repos/opum-ai/opum-context/git/ref/tags/v${VERSION}`))
              return {
                stdout: JSON.stringify({ ref: `refs/tags/v${VERSION}`, object: { type: "commit", sha: COMMIT } }),
              };
            throw Object.assign(new Error("stub: no further reads"), { stderr: "stub: no further reads" });
          },
          out: () => {},
          err: (line: string) => err.push(line),
          readPackageVersion: async () => "0.0.0-not-this",
        });
        expect({ command, code }).toEqual({ command, code: 1 });
        expect(calls[1]).toBe(`gh api --hostname github.com repos/opum-ai/opum-context/actions/runs/${RUN_ID}`);
        expect(err.join("\n")).toContain(`Release run ${RUN_ID} could not be read`);
        expect(existsSync(resolve(dir, "record.json"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Seven of eight: the X-rc.N launcher is staged, the X launcher carried (LCLI-621) ───────────
// Constitution Article 3 clause 5 as amended by ODOC-302. Every refusal runs the REAL path and
// asserts no publish happened, for the reason given above the LCLI-578 block.
describeOnPosix("scripts/publish-release.sh stages the X-rc.N launcher and carries X (LCLI-621)", () => {
  /**
   * An npm whose registry holds `preexisting` (name@version -> dist.integrity) and logs publishes.
   * `broken` answers `npm view <spec> version` for each listed spec with a NON-404 failure (or, for
   * "empty", exit 0 with no output). `flaky` fails a spec's FIRST read after this stub published
   * it with a non-404 error, as a registry blip during the visibility poll would.
   */
  function registryNpm(
    ws: ReturnType<typeof makeWorkspace>,
    preexisting: Record<string, string> = {},
    options: {
      broken?: Record<string, "etimedout" | "empty">;
      flaky?: string;
      /** The first `reads` `npm view <spec> version` answers after the stub published `spec` are E404. */
      lag?: { spec: string; reads: number };
    } = {},
  ) {
    const log = resolve(ws.root, "npm-publish.log");
    const flakyMarker = resolve(ws.root, "flaky-fired");
    const lagCount = resolve(ws.root, "lag-reads");
    writeFileSync(log, "");
    rmSync(flakyMarker, { force: true });
    rmSync(lagCount, { force: true });
    const broken = Object.entries(options.broken ?? {})
      .map(([spec, how]) =>
        how === "empty"
          ? `    "${spec}") [ "$field" = version ] && exit 0 ;;`
          : `    "${spec}") [ "$field" = version ] && { echo "npm error code ETIMEDOUT" >&2; echo "npm error network request to registry.npmjs.org timed out" >&2; exit 1; } ;;`,
      )
      .join("\n");
    const cases = Object.entries(preexisting)
      .map(
        ([spec, sri]) =>
          `    "${spec}") [ "$field" = dist.integrity ] && echo "${sri}" || echo "\${spec##*@}"; exit 0 ;;`,
      )
      .join("\n");
    writeFileSync(
      resolve(ws.bin, "npm"),
      `#!/usr/bin/env bash
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"; field="\${3:-}"
    case "$spec" in
${broken}
    esac
    case "$spec" in
${cases}
    esac
    # Visible once THIS stub has published it: name@version maps back to its tarball's basename.
    n="\${spec%@*}"; f="opum-ai-\${n#@opum-ai/}-\${spec##*@}.tgz"
    while IFS= read -r line; do
      [ "$(basename "$line")" = "$f" ] || continue
      if [ "$spec" = "${options.flaky ?? ""}" ] && [ ! -f "${flakyMarker}" ]; then
        touch "${flakyMarker}"; echo "npm error code ECONNRESET" >&2; exit 1
      fi
      if [ "$spec" = "${options.lag?.spec ?? ""}" ] && [ "$field" = version ]; then
        n=0; [ -f "${lagCount}" ] && n="$(cat "${lagCount}")"; n=$((n + 1)); echo "$n" > "${lagCount}"
        [ "$n" -le ${options.lag?.reads ?? 0} ] && ${NPM_404}
      fi
      echo "\${spec##*@}"; exit 0
    done < "${log}"
    ${NPM_404} ;;
  publish) echo "$2" >> "${log}"; echo "STUB PUBLISH $2"; exit 0 ;;
  *) exit 0 ;;
esac
`,
    );
    chmodSync(resolve(ws.bin, "npm"), 0o755);
    writeFileSync(resolve(ws.bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(resolve(ws.bin, "npx"), 0o755);
    return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  }

  test("positive control: stages the six platforms and the X-rc.N launcher, never the carried X one", () => {
    const ws = makeWorkspace();
    try {
      const published = registryNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        `launcher: staging @opum-ai/context@${LAUNCHER_RC}; carrying @opum-ai/context@${VERSION}`,
      );
      expect(r.out).toContain(`byte-identical once ${LAUNCHER_RC} -> ${VERSION}`);
      expect(published()).toEqual([
        ...PLATFORMS.map((p) => resolve(ws.artifacts, `opum-ai-context-${p}-${VERSION}.tgz`)),
        resolve(ws.artifacts, ws.rootTarball),
      ]);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses a pair that differs beyond the version string, before any registry write", () => {
    const ws = makeWorkspace();
    try {
      // Re-pack the carried X launcher with one extra entry: a valid tarball, a valid README, and
      // not the launcher that was qualified as X-rc.N.
      const stage = resolve(ws.root, "stage-extra");
      mkdirSync(stage);
      execFileSync("tar", ["-xzf", resolve(ws.source, ws.finalTarball)], { cwd: stage });
      writeFileSync(resolve(stage, "package", "NOTICE"), "not in the rc\n");
      execFileSync("tar", ["-czf", resolve(ws.source, ws.finalTarball), "package"], { cwd: stage });
      // The receipt names the carried launcher's bytes (TASK-126), so it is re-issued for the new
      // ones: this test is about the equivalence gate, which must be what refuses.
      const newFinal = sha256(readFileSync(resolve(ws.source, ws.finalTarball)));
      ws.writeReceipt((r) => {
        (r.launcherSubstitution as { finalTarball: { sha256: string } }).finalTarball.sha256 = newFinal;
      });
      const published = registryNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain("package/NOTICE is in the final tarball and missing from the rc");
      expect(r.out).toContain("the launcher equivalence gate refused (exit 1)");
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses when the carried X launcher is absent, even with eight tarballs present", () => {
    const ws = makeWorkspace();
    try {
      rmSync(resolve(ws.source, ws.finalTarball));
      writeFileSync(resolve(ws.source, `opum-ai-context-${VERSION}-extra.tgz`), "not a launcher");
      const published = registryNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`the carried launcher opum-ai-context-${VERSION}.tgz is missing`);
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("refuses two X-rc.N launchers rather than guessing which to stage", () => {
    const ws = makeWorkspace();
    try {
      rmSync(resolve(ws.source, ws.finalTarball));
      writeFileSync(
        resolve(ws.source, `opum-ai-context-${VERSION}-rc.2.tgz`),
        readFileSync(resolve(ws.source, ws.rootTarball)),
      );
      const published = registryNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`expected exactly one launcher tarball opum-ai-context-${VERSION}-rc.<N>.tgz`);
      expect(r.out).toContain("found 2");
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  // opum-cli-e2e ruled at e0021c7 (receipts/README.md blob 76dad762, superseding 4f078e6b here):
  // `tarballs` holds EXACTLY the seven staged packages, never eight. The carried X launcher is never
  // a key there, even at its true digest; its identity lives only in launcherSubstitution.finalTarball.
  test("an eight-entry receipt (the carried X launcher named in tarballs) refuses, whatever the digest", () => {
    const ws = makeWorkspace();
    try {
      const finalSha = sha256(readFileSync(resolve(ws.source, ws.finalTarball)));
      for (const digest of [finalSha, "0".repeat(64)]) {
        ws.writeReceipt((r) => {
          (r.tarballs as Record<string, string>)[ws.finalTarball] = digest;
        });
        const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(REFUSED);
        expect(r.stderr).toContain(
          `tarballs names "${ws.finalTarball}", the built ${VERSION} launcher; a pass-1 receipt's tarballs holds exactly the seven staged packages`,
        );
        expect(r.out).not.toContain("STUB PUBLISH");
      }
      // The seven-entry receipt, the clean case, still stages.
      ws.writeReceipt();
      expect(runScript(ws, ws.root, ws.artifacts).out).toContain("receipt: QUALIFIED (would proceed)");
    } finally {
      ws.cleanup();
    }
  });

  test("an X-rc.N already on the registry with OTHER bytes refuses and names the next N; the same bytes resume", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context@${LAUNCHER_RC}`;
      let published = registryNpm(ws, { [spec]: integrity(Buffer.from("an earlier run's launcher")) });
      const taken = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(taken.code).toBe(1);
      expect(taken.out).toContain(`${spec} is ALREADY on the registry with different bytes`);
      expect(taken.out).toContain("launcher_rc set to the next N");
      expect(taken.out).toContain("Do NOT run npm unpublish");
      // A PRE-WRITE refusal (LCLI-621 review): the pre-flight fires before the platform loop and
      // the registry-visibility wait, so not one package was published and nothing waited.
      expect(published()).toEqual([]);
      expect(taken.out).toContain("pre-flight: anything already on the registry must be this run's bytes");
      expect(taken.out).not.toContain("publishing platform packages first");
      expect(taken.out).not.toContain("gating the root launcher on registry visibility");

      published = registryNpm(ws, { [spec]: integrity(readFileSync(resolve(ws.source, ws.rootTarball))) });
      const resumed = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(resumed.code).toBe(0);
      expect(resumed.out).toContain(`skip     ${spec} (already on the registry as this run's bytes)`);
      expect(published()).not.toContain(resolve(ws.artifacts, ws.rootTarball));
    } finally {
      ws.cleanup();
    }
  });

  // A re-stage as rc.N+1 comes from a NEW Release run, which rebuilds the platforms: its digests and
  // receipt verify against ITS tarballs while the registry keeps an older run's X platform bytes.
  // The skip must compare bytes for platforms exactly as for the launcher (LCLI-621 review).
  test("an X platform package already on the registry with OTHER bytes refuses, and names why a new rc cannot fix it", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context-darwin-arm64@${VERSION}`;
      const published = registryNpm(ws, { [spec]: integrity(Buffer.from("an earlier Release run's platform")) });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${spec} is ALREADY on the registry with different bytes`);
      expect(r.out).toContain("A new launcher_rc\ndoes NOT fix this");
      expect(r.out).toContain(`or by a different Release run than ${RUN_ID}`);
      expect(r.out).toContain("Do NOT run npm unpublish");
      expect(r.out).not.toContain("launcher_rc set to the next N");
      expect(r.out).not.toContain(`skip     ${spec}`);
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("an X platform package already on the registry as THIS run's bytes is skipped, and the rest stage", () => {
    const ws = makeWorkspace();
    try {
      const file = `opum-ai-context-darwin-arm64-${VERSION}.tgz`;
      const spec = `@opum-ai/context-darwin-arm64@${VERSION}`;
      const published = registryNpm(ws, { [spec]: integrity(readFileSync(resolve(ws.source, file))) });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`skip     ${spec} (already on the registry as this run's bytes)`);
      expect(published()).toEqual([
        ...PLATFORMS.filter((p) => p !== "darwin-arm64").map((p) =>
          resolve(ws.artifacts, `opum-ai-context-${p}-${VERSION}.tgz`),
        ),
        resolve(ws.artifacts, ws.rootTarball),
      ]);
    } finally {
      ws.cleanup();
    }
  });

  test("the pre-flight refuses a foreign LAST platform package before the first platform publishes", () => {
    // win32-x64 is the last of the six in the loop, so a refusal reached only there would come
    // after five publishes. The pre-flight must see it first.
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context-win32-x64@${VERSION}`;
      const published = registryNpm(ws, { [spec]: integrity(Buffer.from("an earlier Release run's platform")) });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${spec} is ALREADY on the registry with different bytes`);
      expect(published()).toEqual([]);
      expect(r.out).not.toContain("publishing platform packages first");
    } finally {
      ws.cleanup();
    }
  });

  test("the pre-flight reports a matching package as held, and the dry run makes the same check", () => {
    const ws = makeWorkspace();
    try {
      const file = `opum-ai-context-linux-x64-${VERSION}.tgz`;
      const spec = `@opum-ai/context-linux-x64@${VERSION}`;
      registryNpm(ws, { [spec]: integrity(readFileSync(resolve(ws.source, file))) });
      const held = runScript(ws, ws.root, ws.artifacts);
      expect(held.code).toBe(0);
      expect(held.out).toContain(`held     ${spec} (already on the registry as this run's bytes; will be skipped)`);
      registryNpm(ws, { [spec]: integrity(Buffer.from("other")) });
      const refused = runScript(ws, ws.root, ws.artifacts);
      expect(refused.code).toBe(1);
      expect(refused.out).toContain(`${spec} is ALREADY on the registry with different bytes`);
      expect(refused.out).not.toContain("would    npm publish");
    } finally {
      ws.cleanup();
    }
  });

  test("an already-published package whose integrity cannot be read refuses rather than skipping unverified", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context-darwin-arm64@${VERSION}`;
      const published = registryNpm(ws, { [spec]: "" });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain("registry dist.integrity <unreadable>");
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  // "Is it already published?" reads absent ONLY from npm's own not-found (LCLI-621 review). A flaky
  // or lagging read taken as absent would let the pre-flight pass a taken X-rc.N, publish all six
  // platforms, wait out the visibility window, and only refuse at the launcher.
  test("a NON-404 failure on the pre-flight's probe refuses with zero publishes, and the report says UNREADABLE", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context@${LAUNCHER_RC}`;
      const published = registryNpm(ws, {}, { broken: { [spec]: "etimedout" } });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(new RegExp(`@opum-ai/context +${LAUNCHER_RC.replaceAll(".", "\\.")} UNREADABLE`));
      expect(r.out).toContain(`could not tell whether ${spec} is already on the registry`);
      expect(r.out).toContain("npm error code ETIMEDOUT");
      expect(r.out).not.toContain("publishing platform packages first");
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("an exit-0 probe that prints nothing is unreadable too, not present and not absent", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context-darwin-x64@${VERSION}`;
      const published = registryNpm(ws, {}, { broken: { [spec]: "empty" } });
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`could not tell whether ${spec} is already on the registry`);
      expect(published()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  test("npm's own 404 still counts as unpublished: reported ABSENT, and all seven stage", () => {
    const ws = makeWorkspace();
    try {
      const published = registryNpm(ws);
      const r = runScript(ws, ws.root, ws.artifacts, REAL_RUN, []);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(new RegExp(`@opum-ai/context-darwin-arm64 +${VERSION.replaceAll(".", "\\.")} ABSENT`));
      expect(r.out).not.toContain("could not tell whether");
      expect(published()).toHaveLength(7);
    } finally {
      ws.cleanup();
    }
  });

  test("the visibility POLL still retries a non-404 failure rather than dying (its semantics are unchanged)", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context-linux-arm64@${VERSION}`;
      const published = registryNpm(ws, {}, { flaky: spec });
      // A real window, so the poll has room to retry once (one 5s backoff).
      const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, REGISTRY_WINDOW_SECONDS: "60" }, []);
      expect(r.code).toBe(0);
      expect(existsSync(resolve(ws.root, "flaky-fired"))).toBe(true);
      expect(r.out).toContain("waiting  1 package(s) not visible yet");
      expect(r.out).not.toContain("could not tell whether");
      expect(published()).toHaveLength(7);
    } finally {
      ws.cleanup();
    }
  });

  // LCLI-618 AC3. On the 0.11.0 staging run the registry-state table was printed straight after the
  // launcher's publish and read it as ABSENT through ordinary propagation lag, while the visibility
  // poll and the smoke after it found the launcher. The table is now taken AFTER that gate. The stub
  // makes the launcher's first read after its publish a 404, as a lagging replica answers.
  test("the post-publish registry-state table is taken AFTER the visibility gate, so a lagging launcher is not ABSENT", () => {
    const ws = makeWorkspace();
    try {
      const spec = `@opum-ai/context@${LAUNCHER_RC}`;
      const published = registryNpm(ws, {}, { lag: { spec, reads: 1 } });
      // A real window, so the poll has room to re-read once (one 5s backoff).
      const r = runScript(ws, ws.root, ws.artifacts, { ...REAL_RUN, REGISTRY_WINDOW_SECONDS: "60" }, []);
      expect(r.code).toBe(0);
      expect(published()).toHaveLength(7);
      // Positive control: the lag really fired (the launcher was read at least twice after its publish).
      expect(Number(readFileSync(resolve(ws.root, "lag-reads"), "utf8"))).toBeGreaterThanOrEqual(2);
      // The property: the last table comes after the poll saw the launcher, and reports it present.
      const visibleAt = r.out.indexOf(`visible  ${spec} after`);
      const tableAt = r.out.lastIndexOf(`registry state for ${VERSION} (launcher ${LAUNCHER_RC})`);
      const table = r.out.slice(tableAt, r.out.indexOf("────", tableAt + 1));
      expect(table).not.toContain("ABSENT");
      expect(table).toMatch(new RegExp(`@opum-ai/context +${LAUNCHER_RC.replaceAll(".", "\\.")} present`));
      expect(visibleAt).toBeGreaterThan(-1);
      expect(tableAt).toBeGreaterThan(visibleAt);
      // And the lag was the poll's to wait out, not the table's to absorb.
      expect(r.out).toContain("waiting  1 package(s) not visible yet");
      // The END-OF-RUN checklist is the staging one (LCLI-618 AC1), not only --print-checklist's.
      const closing = r.out.slice(r.out.lastIndexOf(`PUBLISHED ${VERSION} under the release-candidate dist-tag`));
      expect(closing).toContain("STAGED IS NOT RELEASED");
      expect(closing).toContain(`--release-run ${RUN_ID} --without-alias --promote`);
      expect(closing).not.toMatch(/readme|gh release|opum-marketplace/i);
    } finally {
      ws.cleanup();
    }
  });

  test("--verify-only reports the launcher at the X-rc.N release-candidate names, with no artifacts", () => {
    const ws = makeWorkspace();
    try {
      writeFileSync(
        resolve(ws.bin, "npm"),
        `#!/usr/bin/env bash
[ "$1" = view ] || exit 0
case "$2 \${3:-}" in
  "@opum-ai/context dist-tags.release-candidate") echo "${LAUNCHER_RC}" ;;
  "@opum-ai/context@${LAUNCHER_RC} version") echo "${LAUNCHER_RC}" ;;
  *) ${NPM_404} ;;
esac
`,
      );
      chmodSync(resolve(ws.bin, "npm"), 0o755);
      const r = runScript(ws, ws.root, resolve(ws.root, "absent"), { GH_FAIL_ALL: "1" }, ["--verify-only"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`registry state for ${VERSION} (launcher ${LAUNCHER_RC})`);
      expect(r.out).toMatch(new RegExp(`@opum-ai/context +${LAUNCHER_RC.replaceAll(".", "\\.")} present`));
    } finally {
      ws.cleanup();
    }
  });
});

// ── The registry window and the propagation cushion are whole seconds (LCLI-629) ─────────────────
// Measured on the real script before this guard existed, under macOS /bin/bash 3.2.57 (recorded on
// LCLI-629): REGISTRY_WINDOW_SECONDS=30m or 08 aborted the compound command holding the visibility
// gate and the cushion, and the ROOT LAUNCHER was published over a platform package that never
// became visible, exit 0; =abc exited 0 after six platform publishes; a cushion of abc or 5+newline
// was skipped by a failing `sleep`, and 30m was a real 30-minute sleep. So every refusal here runs
// the REAL publish path under /bin/bash and asserts, from an npm stub that logs EVERY call, that npm
// was never invoked at all: no ping, no read, no publish.
describeOnPosix("scripts/publish-release.sh registry window and cushion (LCLI-629)", () => {
  /**
   * Every npm argv is logged; a package is visible once this stub has published its tarball.
   * `lagOnce` names one name@version whose FIRST read after its publish is still a 404, so the
   * visibility gate prints one "waiting" line, which carries the window it is counting down.
   */
  function loggedNpm(ws: ReturnType<typeof makeWorkspace>, lagOnce = "") {
    const log = resolve(ws.root, "npm-argv.log");
    const published = resolve(ws.root, "npm-published.log");
    const lagged = resolve(ws.root, "npm-lagged");
    writeFileSync(log, "");
    writeFileSync(published, "");
    writeFileSync(
      resolve(ws.bin, "npm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
case "\${1:-}" in
  ping) exit 0 ;;
  view)
    spec="$2"; n="\${spec%@*}"; f="opum-ai-\${n#@opum-ai/}-\${spec##*@}.tgz"
    if grep -qxF "$f" "${published}"; then
      if [ "$spec" = "${lagOnce}" ] && [ ! -f "${lagged}" ]; then touch "${lagged}"; ${NPM_404}; fi
      echo "\${spec##*@}"; exit 0
    fi
    ${NPM_404} ;;
  publish) basename "$2" >> "${published}"; echo "STUB PUBLISH $2"; exit 0 ;;
  *) exit 0 ;;
esac
`,
    );
    chmodSync(resolve(ws.bin, "npm"), 0o755);
    writeFileSync(resolve(ws.bin, "npx"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(resolve(ws.bin, "npx"), 0o755);
    const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
    return { calls: () => lines(log), published: () => lines(published) };
  }

  // The harness defaults `bash` to whatever PATH resolves; the operator's shell is /bin/bash, and
  // on darwin that is 3.2, where these values went wrong. So these drive it, and prove the version.
  const BASH = "/bin/bash";
  test("the refusals below run under /bin/bash, which on darwin is 3.2", () => {
    const version = execFileSync(BASH, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" });
    if (process.platform === "darwin") expect(version).toMatch(/^3\.2\./);
    else expect(version).toMatch(/^\d+\.\d+\./);
  });

  // `abc` first in each list on purpose: without the guard it fails in about a second (the window
  // exits 0, the cushion's `sleep` fails) rather than sleeping 30 minutes on the cushion's `30m`.
  const MALFORMED = ["abc", "30m", "08", "5\n", " 30", "-5", "1e3", "1234567890"];
  const refusal = (name: string) => `ERROR: ${name} must be a whole number of seconds`;

  function refusesEverything(name: string, other: string, flags: string[]) {
    for (const value of MALFORMED) {
      const ws = makeWorkspace();
      try {
        const npm = loggedNpm(ws);
        const r = runScript(ws, ws.root, ws.artifacts, { [name]: value, [other]: "0" }, flags, BASH);
        expect({ name, value, code: r.code }).toEqual({ name, value, code: 2 });
        expect(r.stderr).toContain(refusal(name));
        expect(r.stderr).toContain("No version-parity read, download or registry call was made (LCLI-629)");
        // Nothing read and nothing written: npm never ran, no artifact was downloaded, and the
        // version-parity read (the first thing the script reads) was never attempted.
        expect({ value, calls: npm.calls() }).toEqual({ value, calls: [] });
        expect(existsSync(ws.artifacts)).toBe(false);
        expect(r.out).not.toContain("version parity");
        expect(r.out).not.toContain("STUB PUBLISH");
      } finally {
        ws.cleanup();
      }
    }
  }

  test("a malformed REGISTRY_WINDOW_SECONDS is refused before anything is read or published", () => {
    refusesEverything("REGISTRY_WINDOW_SECONDS", "PROPAGATION_CUSHION_SECONDS", []);
  });

  test("a malformed PROPAGATION_CUSHION_SECONDS is refused before anything is read or published", () => {
    refusesEverything("PROPAGATION_CUSHION_SECONDS", "REGISTRY_WINDOW_SECONDS", []);
  });

  // A rehearsal that passed over a value the real run refuses would read as a green light, and the
  // dry run prints the cushion it would wait ("30ms more" for 30m, before this guard).
  test("the dry run refuses a malformed value too, and reads nothing", () => {
    for (const name of ["REGISTRY_WINDOW_SECONDS", "PROPAGATION_CUSHION_SECONDS"]) {
      const ws = makeWorkspace();
      try {
        const npm = loggedNpm(ws);
        const r = runScript(ws, ws.root, ws.artifacts, { [name]: "30m" }, ["--dry-run"], BASH);
        expect({ name, code: r.code }).toEqual({ name, code: 2 });
        expect(r.stderr).toContain(refusal(name));
        expect(npm.calls()).toEqual([]);
        expect(r.out).not.toContain("DRY RUN complete");
      } finally {
        ws.cleanup();
      }
    }
  });

  test("the value is shown only printf %q escaped, on the one ERROR line", () => {
    const ws = makeWorkspace();
    try {
      loggedNpm(ws);
      const injected = "30m\nERROR: injected\nPUBLISHED 9.9.9";
      const r = runScript(ws, ws.root, ws.artifacts, { REGISTRY_WINDOW_SECONDS: injected }, [], BASH);
      expect(r.code).toBe(2);
      const errorLines = r.stderr.split("\n").filter((line) => line.startsWith("ERROR:"));
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toContain(String.raw`got $'30m\nERROR: injected\nPUBLISHED 9.9.9'.`);
      expect(r.out.split("\n").some((line) => line.startsWith("PUBLISHED"))).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  // Run as `sh script`, bash is in POSIX mode, and macOS's /bin/sh (bash 3.2) `echo` then expands
  // the `\n` inside %q's `$'...'` back into a real newline, so an `echo` of the escaped value printed
  // the injected lines after all. The line is written by printf. Only where /bin/sh IS bash: dash
  // (Ubuntu's /bin/sh) has no `[[` or `printf %q` and is not a shell this script supports.
  const SH_IS_BASH =
    process.platform !== "win32" &&
    execFileSync("/bin/sh", ["-c", 'printf %s "${BASH_VERSION:-}"'], { encoding: "utf8" }) !== "";
  test.skipIf(!SH_IS_BASH)("under /bin/sh (bash in POSIX mode) the escaped value still stays on one line", () => {
    const ws = makeWorkspace();
    try {
      const npm = loggedNpm(ws);
      const injected = "30m\nERROR: injected\nPUBLISHED 9.9.9";
      const r = runScript(ws, ws.root, ws.artifacts, { REGISTRY_WINDOW_SECONDS: injected }, [], "/bin/sh");
      expect(r.code).toBe(2);
      const lines = r.stderr.split("\n").filter(Boolean);
      expect(lines).toEqual([expect.stringContaining(String.raw`got $'30m\nERROR: injected\nPUBLISHED 9.9.9'.`)]);
      expect(lines[0]).toStartWith("ERROR: REGISTRY_WINDOW_SECONDS must be a whole number of seconds");
      expect(npm.calls()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  // --print-checklist reads neither and must need nothing; --verify-only reads neither and is the
  // recovery command the propagation-timeout message sends an operator to, so a stale value left in
  // their shell must not block it. Both still work with the worst value in both variables.
  test("--print-checklist and --verify-only are exempt: they read neither variable", () => {
    const bad = { REGISTRY_WINDOW_SECONDS: "30m", PROPAGATION_CUSHION_SECONDS: "abc" };
    const ws = makeWorkspace();
    try {
      const npm = loggedNpm(ws);
      const checklist = runScript(ws, ws.root, ws.artifacts, bad, ["--print-checklist"], BASH);
      expect(checklist.code).toBe(0);
      expect(checklist.out).toContain(`PUBLISHED ${VERSION} under the release-candidate dist-tag.`);
      expect(npm.calls()).toEqual([]);
      const verify = runScript(ws, ws.root, resolve(ws.root, "absent"), bad, ["--verify-only"], BASH);
      expect(verify.code).toBe(0);
      expect(verify.out).toContain(`registry state for ${VERSION}`);
      expect(verify.stderr).not.toContain("must be a whole number of seconds");
      // Positive control: it really did read the registry.
      expect(npm.calls().filter((c) => c.startsWith("view ")).length).toBeGreaterThan(0);
    } finally {
      ws.cleanup();
    }
  });

  // UNSET, not empty: runScript spreads process.env, so each variable is deleted from what the
  // script receives. The dry run prints the cushion's default; on the real path one lagging read
  // makes the gate print the window it is counting down, which is the window's default.
  test("unset keeps the defaults: a 1800s window and a 20s cushion", () => {
    const unset = { REGISTRY_WINDOW_SECONDS: undefined, PROPAGATION_CUSHION_SECONDS: undefined };
    const dry = makeWorkspace();
    try {
      const npm = loggedNpm(dry);
      const r = runScript(dry, dry.root, dry.artifacts, unset, ["--dry-run"], BASH);
      expect(r.code).toBe(0);
      expect(r.out).toContain("20s more, before publishing the root launcher");
      expect(npm.calls().length).toBeGreaterThan(0);
    } finally {
      dry.cleanup();
    }
    const ws = makeWorkspace();
    try {
      const npm = loggedNpm(ws, `@opum-ai/context-linux-arm64@${VERSION}`);
      // The cushion is zeroed here so the run does not sleep its 20s default; the window stays unset.
      const r = runScript(ws, ws.root, ws.artifacts, { ...unset, PROPAGATION_CUSHION_SECONDS: "0" }, [], BASH);
      expect(r.code).toBe(0);
      // The script prints `deadline - now` after the first poll, so a whole-second boundary
      // crossed during that poll prints 1799s (measured: 3 of 51 runs). Any value in
      // 1701..1800 still proves the 1800 default rather than another window.
      expect(r.out).toMatch(/waiting {2}1 package\(s\) not visible yet; (1800|17\d\d)s of the shared window left/);
      expect(npm.published()).toEqual([...PLATFORMS.map((p) => `opum-ai-context-${p}-${VERSION}.tgz`), ws.rootTarball]);
    } finally {
      ws.cleanup();
    }
  });

  test("empty keeps the defaults, and a valid value reaches the gate and publishes all seven", () => {
    // Empty cushion: the dry run prints the default it would wait, 20s.
    const dry = makeWorkspace();
    try {
      loggedNpm(dry);
      const r = runScript(dry, dry.root, dry.artifacts, { PROPAGATION_CUSHION_SECONDS: "" }, ["--dry-run"], BASH);
      expect(r.code).toBe(0);
      expect(r.out).toContain("20s more, before publishing the root launcher");
    } finally {
      dry.cleanup();
    }
    // Empty window (default 1800) on the real path: the gate polls, sees all six, and the launcher
    // follows. The cushion is zeroed so the run does not sleep its 20s default.
    const ws = makeWorkspace();
    try {
      const npm = loggedNpm(ws);
      const r = runScript(
        ws,
        ws.root,
        ws.artifacts,
        { REGISTRY_WINDOW_SECONDS: "", PROPAGATION_CUSHION_SECONDS: "0" },
        [],
        BASH,
      );
      expect(r.code).toBe(0);
      expect(r.out).toContain(`visible  @opum-ai/context-linux-arm64@${VERSION}`);
      expect(npm.published()).toEqual([...PLATFORMS.map((p) => `opum-ai-context-${p}-${VERSION}.tgz`), ws.rootTarball]);
    } finally {
      ws.cleanup();
    }
  });
});

// One grammar across the places that VALIDATE a registry window (LCLI-629 AC3): this script's
// `window_re`, scripts/readme-readback.sh's (held by test/promote-latest.test.ts) and
// promote-latest.mjs's exported REGISTRY_WINDOW. A plain file read, so it runs on every platform.
// Three further sites are held to the same source by their own files rather than here, so this
// comment does not go stale with them: .github/workflows/release.yml's post-publish visibility wait
// (LCLI-630) and its pre-publish refusal (LCLI-634), both in
// test/lcli634-release-window-preflight.test.ts, and scripts/release-provenance.mjs's
// `--wait-seconds`, which was a parseInt until LCLI-634 gave it the same literal.
describe("scripts/publish-release.sh window grammar (LCLI-629)", () => {
  test("one grammar: publish-release.sh's window_re is REGISTRY_WINDOW's source, byte for byte", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const literals = [...script.matchAll(/^window_re='([^']*)'$/gm)].map((m) => m[1]);
    expect(literals).toEqual([REGISTRY_WINDOW.source]);
  });
});
