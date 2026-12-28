import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { writeHostProgramWrapper } from "./host-program";
import {
  ALIAS_BIND_RUN,
  ALIAS_WRITE_RUN,
  FINALIZE_LATEST_NAME,
  FINALIZE_NOTICE_NAME,
  FINALIZE_PEEL_NAME,
  FINALIZE_TAG_NAME,
  INSTALL_NAME,
  PROMOTE_BIND_RUN,
  PROMOTE_WRITE_RUN,
  RECHECK_NAME_ALIAS,
  RECHECK_NAME_PROMOTE,
  RECHECK_RUN_ALIAS,
  RECHECK_RUN_PROMOTE,
  TOKEN_NAME,
} from "./release-promote-scan";

/**
 * OCTX-865/OCTX-867 whole-step tests: the REAL workflow run blocks (extracted from
 * release-promote.yml where the structural tests do not already bind them) are executed in a temp
 * workspace against a stub npm/gh and a synthetic verified npm-12.2.3/v24 toolchain tree (so the
 * pinned PRELUDE and TREE_PROOF execute for real without the network). Proved here:
 *   - the re-check guard is step 0, exits 0 on valid inputs, re-checks every gate output and
 *     inputs.phase, and OCTX-865 AC0's closure refusal is gone (AC0, OCTX-867);
 *   - finalize carries the G3 read with --promoted and the independent tag peel assertion;
 *   - alias staging refuses a tarball whose sha512 is not alias_integrity (red) and stages when
 *     it matches AND the consumer-side read passes (green) (AC1);
 *   - a failing consumer-side read refuses the alias with no npm stage publish;
 *   - a promote tarball matching TARBALL_SHA512 but NOT LAUNCHER_INTEGRITY refuses before any
 *     dist-tag add or stage publish (N4);
 *   - any failure prints the exact dist-tag restore lines and runs no unpublish / automatic
 *     restore (AC2);
 *   - the downloaded tarball's digest is re-checked before any write, so a mismatch refuses;
 *   - the prelude refuses BASH_ENV, ENV, NODE_OPTIONS, a .npmrc, a foreign userconfig/globalconfig;
 *   - finalize's tag creation/peel assertion, latest verification and failure notice run against
 *     stub gh/npm without network.
 */

const ROOT = join(import.meta.dir, "..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "release-promote.yml");
// The whole-step harness builds a POSIX toolchain tree (symlinks, /usr/bin/tar, /bin/bash) and
// executes the workflow's pinned bash run blocks under it, the same POSIX-only shape as
// test/release-credential-scan.test.ts's describeOnPosix; Windows has no /usr/bin/tar and needs
// elevation for symlinks. The structural workflow tests run on every platform.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;
const HOST_NODE = Bun.which("node") ?? "";
const NODE_SHA_PIN = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";
const NPM_INTEGRITY_PIN =
  "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const NPM_BIN_NAMES = [
  "arborist",
  "cssesc",
  "installed-package-contents",
  "node-gyp",
  "node-which",
  "nopt",
  "pacote",
  "qrcode-terminal",
  "semver",
];
const VERSION = "1.0.0";
const LAUNCHER = "@opum-ai/context";
const ALIAS = "@opum-ai/lore";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
const ALL_PACKAGES = [...PLATFORMS.map((platform) => `${LAUNCHER}-${platform}`), LAUNCHER, ALIAS];

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const integrityOf = (bytes: Buffer | string) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function npmStub(configDir: string): string {
  const config = configDir.replaceAll("\\", "/");
  return [
    "#!/usr/bin/env bash",
    "set -u",
    `config="${config}"`,
    'printf "%s\\n" "$*" >> "$config/calls.log"',
    'if [ -f "$config/fail-match" ]; then',
    "  while IFS= read -r pattern; do",
    '    [ -n "$pattern" ] || continue',
    '    case "$*" in',
    '      *"$pattern"*) echo "npm error stub forced failure" >&2; exit 1 ;;',
    "    esac",
    '  done < "$config/fail-match"',
    "fi",
    'sub="${1:-}"; [ "$#" -gt 0 ] && shift || true',
    // `stage list <name> --json`: the text set for that package, else npm's empty list.
    'if [ "$sub" = "stage" ] && [ "${1:-}" = "list" ]; then',
    '  held="$config/staged-${2##*/}"',
    '  if [ -f "$held" ]; then while IFS= read -r line; do printf \'%s\\n\' "$line"; done < "$held"; else echo \'[]\'; fi',
    "  exit 0",
    "fi",
    'if [ "$sub" = "view" ]; then',
    '  spec="${1:-}"; field="${2:-}"; [ "$#" -gt 1 ] && shift 2 || true',
    "  while IFS='|' read -r vspec vfield vstatus voutput; do",
    '    [ -n "$vspec" ] || continue',
    '    if [ "$vspec" = "$spec" ] && [ "$vfield" = "$field" ]; then',
    '      if [ "$vstatus" = "0" ] && [ -n "$voutput" ]; then printf "%s\\n" "$voutput"; fi',
    '      exit "$vstatus"',
    "    fi",
    '  done < "$config/views.tsv"',
    '  echo "npm error code E404" >&2',
    '  echo "npm error No match found for version" >&2',
    "  exit 1",
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

interface View {
  status: number;
  stdout?: string;
}

function makeChain(options: { hostNode?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "octx865-chain-"));
  made.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const temp = join(root, "temp");
  mkdirSync(temp);
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const toolcache = join(root, "toolcache");
  const nodeRoot = join(toolcache, "node", "24.24.0", "x64");
  const toolBin = join(nodeRoot, "bin");
  mkdirSync(toolBin, { recursive: true });
  const nodeSource = writeHostProgramWrapper(options.hostNode ?? HOST_NODE, join(toolBin, "node"));
  const nodeSha = createHash("sha256").update(nodeSource).digest("hex");

  const config = join(root, "npm-stub");
  mkdirSync(config);
  writeFileSync(join(config, "views.tsv"), "");
  writeFileSync(join(config, "fail-match"), "");
  writeFileSync(join(config, "calls.log"), "");

  // A synthetic verified npm-12.2.3 tarball whose installed tree is the TREE_PROOF's exact
  // shape: the package contents plus node_modules/.bin with the nine measured symlinks.
  const pkg = join(root, "pkg");
  mkdirSync(join(pkg, "package", "bin"), { recursive: true });
  writeFileSync(join(pkg, "package", "package.json"), JSON.stringify({ name: "npm", version: "12.2.3" }));
  writeFileSync(join(pkg, "package", "bin", "npm-cli.js"), npmStub(config));
  chmodSync(join(pkg, "package", "bin", "npm-cli.js"), 0o755);
  for (const name of NPM_BIN_NAMES) {
    mkdirSync(join(pkg, "package", "node_modules", name), { recursive: true });
    writeFileSync(join(pkg, "package", "node_modules", name, "package.json"), "{}");
  }
  const tgz = join(temp, "npm-12.2.3.tgz");
  const tar = Bun.spawnSync({ cmd: ["/usr/bin/tar", "-czf", tgz, "-C", pkg, "package"] });
  if (tar.exitCode !== 0) throw new Error(tar.stderr.toString());
  const extract = join(root, "extract");
  mkdirSync(extract);
  const untar = Bun.spawnSync({ cmd: ["/usr/bin/tar", "-xzf", tgz, "-C", extract] });
  if (untar.exitCode !== 0) throw new Error(untar.stderr.toString());
  const npmRoot = join(nodeRoot, "lib", "node_modules", "npm");
  mkdirSync(dirname(npmRoot), { recursive: true });
  cpSync(join(extract, "package"), npmRoot, { recursive: true });
  const installedCli = join(npmRoot, "bin", "npm-cli.js");
  chmodSync(installedCli, 0o755);
  symlinkSync(installedCli, join(toolBin, "npm"));
  const binLinks = join(npmRoot, "node_modules", ".bin");
  mkdirSync(binLinks, { recursive: true });
  for (const name of NPM_BIN_NAMES) symlinkSync(`../${name}/package.json`, join(binLinks, name));
  const npmIntegrity = integrityOf(readFileSync(tgz));
  writeFileSync(
    join(temp, ".npmrc"),
    "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false\n",
  );

  const path = [toolBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
  const callsLog = join(config, "calls.log");

  const ctx = {
    root,
    home,
    temp,
    tmp,
    toolcache,
    config,
    path,
    npmIntegrity,
    callsLog,
    setViews(views: Record<string, View>) {
      const lines = Object.entries(views).map(([key, view]) => {
        const [spec, field] = key.split("|");
        return [spec ?? "", field ?? "", String(view.status), (view.stdout ?? "").trim()].join("|");
      });
      writeFileSync(join(config, "views.tsv"), lines.length ? `${lines.join("\n")}\n` : "");
    },
    setStaged(name: string, text: string) {
      writeFileSync(join(config, `staged-${name.split("/")[1]}`), `${text}\n`);
    },
    failOn(patterns: string[]) {
      writeFileSync(join(config, "fail-match"), patterns.length ? `${patterns.join("\n")}\n` : "");
    },
    clearCalls() {
      writeFileSync(callsLog, "");
    },
    calls() {
      return existsSync(callsLog) ? readFileSync(callsLog, "utf8") : "";
    },
    withPins(script: string) {
      return script.split(NODE_SHA_PIN).join(nodeSha).split(NPM_INTEGRITY_PIN).join(npmIntegrity);
    },
    run(script: string, env: Record<string, string> = {}) {
      const stepPath = join(root, "step.sh");
      writeFileSync(stepPath, script);
      const result = Bun.spawnSync({
        cmd: ["/bin/bash", "-e", "step.sh"],
        cwd: root,
        env: {
          PATH: path,
          HOME: home,
          TMPDIR: tmp,
          RUNNER_TEMP: temp,
          RUNNER_TOOL_CACHE: toolcache,
          NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
          NODE_AUTH_TOKEN: "test-stage-token-value",
          // The GitHub runner's OIDC and GitHub_* variables: the pinned npm wrapper passes these
          // through its /usr/bin/env -i allowlist for --provenance; the runner sets them on a job
          // with id-token: write.
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
          GITHUB_ACTIONS: "true",
          GITHUB_WORKFLOW_REF: "opum-ai/opum-context/.github/workflows/release-promote.yml@refs/heads/main",
          GITHUB_REPOSITORY: "opum-ai/opum-context",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY_ID: "123",
          GITHUB_REPOSITORY_OWNER_ID: "456",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: "b".repeat(40),
          RUNNER_ENVIRONMENT: "github-hosted",
          GITHUB_RUN_ID: "999",
          GITHUB_RUN_ATTEMPT: "1",
          ...env,
        } as Record<string, string>,
      });
      return {
        code: result.exitCode,
        out: result.stdout.toString() + result.stderr.toString(),
        calls: ctx.calls(),
      };
    },
    writeTarball(basename: string, bytes: Buffer) {
      mkdirSync(join(root, "staging-tarball"), { recursive: true });
      writeFileSync(join(root, "staging-tarball", basename), bytes);
      return integrityOf(bytes);
    },
  };
  return ctx;
}

function platformIntegrity(name: string) {
  return integrityOf(`platform bytes for ${name}@${VERSION}`);
}
function platformIntegrities() {
  return PLATFORMS.map((platform) => {
    const name = `${LAUNCHER}-${platform}`;
    return `${name}=${platformIntegrity(name)}`;
  }).join(" ");
}
function platformViews() {
  const views: Record<string, View> = {};
  for (const platform of PLATFORMS) {
    const name = `${LAUNCHER}-${platform}`;
    views[`${name}@${VERSION}|dist.integrity`] = { status: 0, stdout: `${platformIntegrity(name)}\n` };
  }
  return views;
}
function priorLatestLines() {
  return ALL_PACKAGES.map((name) => `${name}\t${name === ALIAS ? "0.6.0" : "0.0.0"}`).join("\n");
}
function restoreLine(name: string, prior: string) {
  return `npm dist-tag add "${name}@${prior}" latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`;
}

describeOnPosix("OCTX-959: the host node wrapper runs node in its own folder", () => {
  test("a fake host node that needs a sibling file runs from makeChain's tool folder, while a copy cannot start", () => {
    const root = mkdtempSync(join(tmpdir(), "octx959-fake-host-"));
    made.push(root);
    const hostBin = join(root, "host", "bin");
    mkdirSync(hostBin, { recursive: true });
    const fakeHost = join(hostBin, "node");
    writeFileSync(
      fakeHost,
      [
        "#!/bin/sh",
        'dir="$(/usr/bin/dirname "$0")"',
        'if [ ! -f "$dir/libnode.fake" ]; then',
        '  echo "fake node: libnode.fake is missing beside $0" >&2',
        "  exit 127",
        "fi",
        'echo "fake node ran: $*"',
        "",
      ].join("\n"),
    );
    chmodSync(fakeHost, 0o755);
    writeFileSync(join(hostBin, "libnode.fake"), "the library beside the host node\n");
    // The old fixture shape: a copy in another folder has no sibling library and cannot start,
    // exactly as node on the macOS runner cannot find libnode.127.dylib beside a copy.
    const copied = join(root, "copied", "node");
    mkdirSync(dirname(copied), { recursive: true });
    copyFileSync(fakeHost, copied);
    chmodSync(copied, 0o755);
    const copyRun = Bun.spawnSync({ cmd: [copied] });
    expect(copyRun.exitCode).not.toBe(0);
    expect(copyRun.stderr.toString()).toContain("libnode.fake is missing");
    // The tool folder makeChain builds holds a wrapper that execs the fake host in its own folder.
    const chain = makeChain({ hostNode: fakeHost });
    const run = chain.run("node --version");
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain("fake node ran: --version");
  });
});

describeOnPosix("AC0: the re-check guard is step 0, and finalize carries the G3 read and the peel check", () => {
  const baseEnv = () => ({
    CANDIDATE_RUN_ID: "654321",
    SHA: "b".repeat(40),
    RELEASE_SHA: "b".repeat(40),
    VERSION,
    LAUNCHER_VERSION: VERSION,
    ALIAS_INTEGRITY: `sha512-${"A".repeat(86)}==`,
    LAUNCHER_INTEGRITY: `sha512-${"B".repeat(86)}==`,
  });

  test("step 0 of both credential jobs is the pinned re-check guard, before any download/setup/checkout; finalize carries G3 + peel (AC0)", () => {
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
    expect(doc.jobs.promote.steps[0].name).toBe(RECHECK_NAME_PROMOTE);
    expect(doc.jobs.promote.steps[0].run).toBe(RECHECK_RUN_PROMOTE);
    expect(doc.jobs.promote.steps[0].uses).toBeUndefined();
    expect(doc.jobs.alias.steps[0].name).toBe(RECHECK_NAME_ALIAS);
    expect(doc.jobs.alias.steps[0].run).toBe(RECHECK_RUN_ALIAS);
    expect(doc.jobs.alias.steps[0].uses).toBeUndefined();
    // Nothing precedes step 0 by construction (index 0); no `uses` may be the first step.
    expect(doc.jobs.promote.steps[0].env).toEqual({ PHASE: "${{ inputs.phase }}" });
    expect(doc.jobs.alias.steps[0].env).toEqual({ PHASE: "${{ inputs.phase }}" });
    // AC0 (OCTX-867): the OCTX-865 blanket closure refusal is gone from both re-check guards,
    // and the finalize job carries the G3 read and the tag peel assertion that license them.
    for (const job of ["promote", "alias"]) {
      const text = `${doc.jobs[job].steps[0].name}\n${doc.jobs[job].steps[0].run}`;
      for (const banned of ["CLOSED", "fail-closed", "OCTX-867", "Refuse --"]) expect(text, job).not.toContain(banned);
    }
    expect(doc.jobs.finalize).toBeDefined();
    expect(doc.jobs.finalize.if).toBe("inputs.phase == 'finalize'");
    const finalizeText = JSON.stringify(doc.jobs.finalize);
    for (const needle of [
      "--post --promoted",
      "--require-attestations",
      "--expect-repo",
      "--expect-commit",
      "git/ref/tags/v${process.env.VERSION}",
      "type=commit",
      "github-release.mjs --version",
    ]) {
      expect(finalizeText, needle).toContain(needle);
    }
    // Phase gating is on the job-level if: (no status function).
    expect(doc.jobs.plan.if).toBe("inputs.phase == 'promote' || inputs.phase == 'alias'");
    expect(doc.jobs.promote.if).toBe("inputs.phase == 'promote'");
    expect(doc.jobs.alias.if).toBe("inputs.phase == 'alias'");
    // setup-node is the pinned v5.0.0 action with exactly the three pinned inputs in both jobs.
    for (const job of ["promote", "alias"]) {
      const setup = doc.jobs[job].steps.find((step: any) => String(step.uses ?? "").startsWith("actions/setup-node@"));
      expect(setup.uses).toBe("actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444");
      expect(setup.with).toEqual({
        "node-version": "24.24.0",
        "registry-url": "https://registry.npmjs.org",
        "package-manager-cache": false,
      });
      const install = doc.jobs[job].steps.find((step: any) => step.name === INSTALL_NAME);
      expect(install.shell).toBe("bash");
      expect(install.run.split(NODE_SHA_PIN).length).toBe(2);
      expect(
        doc.jobs[job].steps.filter((step: any) => step.uses !== undefined).map((step: any) => step.uses.split("@")[0]),
      ).toEqual(["actions/download-artifact", "actions/setup-node"]);
    }
  });

  test("valid inputs exit 0 at the re-check guard; no CLOSED message, no npm, no output", () => {
    for (const [label, script, phase] of [
      ["promote", RECHECK_RUN_PROMOTE, "promote"],
      ["alias", RECHECK_RUN_ALIAS, "alias"],
    ] as const) {
      const chain = makeChain();
      const r = chain.run(script, { ...baseEnv(), PHASE: phase, GITHUB_SHA: baseEnv().SHA });
      expect(r.code, `${label}: ${r.out}`).toBe(0);
      expect(r.out, label).not.toContain("CLOSED");
      expect(r.out, label).not.toContain("OCTX-867");
      expect(r.calls, label).toBe("");
    }
  });

  test("RED: inputs.phase and every gate output on this route are re-checked by grammar", () => {
    const cases: Array<[string, Record<string, string>, RegExp]> = [
      ["wrong phase", { PHASE: "alias" }, /is for phase=promote only/],
      ["candidate run id", { CANDIDATE_RUN_ID: "0" }, /candidate_run_id .* not a plain positive integer/],
      ["sha malformed", { SHA: "nope", RELEASE_SHA: "nope" }, /gate sha .* not 40 lowercase hex/],
      ["M != S", { RELEASE_SHA: "c".repeat(40) }, /M MUST EQUAL S/],
      ["dispatch GITHUB_SHA is not S", { GITHUB_SHA: "c".repeat(40) }, /dispatch GITHUB_SHA .* is not the gate sha S/],
      ["version malformed", { VERSION: "1.0", LAUNCHER_VERSION: "1.0" }, /gate version .* is not an X\.Y\.Z release/],
      ["rc launcher version", { LAUNCHER_VERSION: `${VERSION}-rc.1` }, /launcher_version .* is not an X\.Y\.Z release/],
      ["launcher version differs", { LAUNCHER_VERSION: "2.0.0" }, /no X-rc\.N launcher/],
      ["alias integrity 64-hex", { ALIAS_INTEGRITY: "a".repeat(64) }, /alias_integrity .* not a sha512 npm integrity/],
      [
        "launcher integrity malformed",
        { LAUNCHER_INTEGRITY: "sha512-abc" },
        /launcher_integrity .* not a sha512 npm integrity/,
      ],
    ];
    for (const [label, over, expected] of cases) {
      const chain = makeChain();
      const r = chain.run(RECHECK_RUN_PROMOTE, { ...baseEnv(), PHASE: "promote", ...over });
      expect(r.code, label).toBe(2);
      expect(r.out, label).toMatch(expected);
      expect(r.calls, label).toBe("");
    }
    const alias = makeChain().run(RECHECK_RUN_ALIAS, { ...baseEnv(), PHASE: "promote" });
    expect(alias.code).toBe(2);
    expect(alias.out).toMatch(/is for phase=alias only/);
    // B1: the alias re-check refuses a dispatch GITHUB_SHA that is not the gate's proven S.
    const aliasDispatch = makeChain().run(RECHECK_RUN_ALIAS, {
      ...baseEnv(),
      PHASE: "alias",
      GITHUB_SHA: "c".repeat(40),
    });
    expect(aliasDispatch.code).toBe(2);
    expect(aliasDispatch.out).toMatch(/dispatch GITHUB_SHA .* is not the gate sha S/);
    expect(aliasDispatch.calls).toBe("");
  });
});

describeOnPosix(
  "AC1/AC2: the alias token step binds alias_integrity, waits for the consumer read, and never restores automatically",
  () => {
    const aliasFixtures = (integrity: string) => {
      const chain = makeChain();
      const bytes = Buffer.from("alias-tarball-bytes\n");
      const actual = chain.writeTarball(`opum-ai-lore-${VERSION}.tgz`, bytes);
      const launcherIntegrity = `sha512-${"L".repeat(86)}==`;
      chain.setViews({
        [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: `${VERSION}\n` },
        [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${launcherIntegrity}\n` },
        [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` },
      });
      const env = {
        VERSION,
        STAGE_NEEDED: "true",
        TARBALL_BASENAME: `opum-ai-lore-${VERSION}.tgz`,
        TARBALL_SHA512: actual,
        ALIAS_INTEGRITY: integrity,
        LAUNCHER_INTEGRITY: launcherIntegrity,
        PRIOR_LATEST: `${ALIAS}\t0.6.0`,
      };
      return { chain, actual, env, launcherIntegrity };
    };

    test("green: matching sha512 + passing consumer read stages the alias X at latest", () => {
      const { chain, actual, env } = aliasFixtures("PLACEHOLDER");
      const green = { ...env, ALIAS_INTEGRITY: actual };
      // A staged version that only starts like X is another version.
      chain.setStaged(ALIAS, `[{"version":"${VERSION}0"}]`);
      const r = chain.run(chain.withPins(ALIAS_WRITE_RUN), green);
      expect(r.code, r.out).toBe(0);
      expect(r.calls).toContain(
        `view ${LAUNCHER}@${VERSION} version --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );
      expect(r.calls).toContain(
        `view ${LAUNCHER}@${VERSION} dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );
      expect(r.calls).toContain(
        `view ${LAUNCHER} dist-tags.latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );
      expect(r.calls).toContain(
        `stage publish ./staging-tarball/opum-ai-lore-${VERSION}.tgz --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );
      expect(r.calls).not.toContain("unpublish");
      expect(r.calls).not.toContain("dist-tag add");
      expect(r.out).not.toContain("Restore any moved dist-tag");
    });

    test("OCTX-1000 RED: an alias X that is only staged is not staged a second time", () => {
      const { chain, actual, env } = aliasFixtures("PLACEHOLDER");
      chain.setStaged(ALIAS, `[{"version":"${VERSION}"}]`);
      const r = chain.run(chain.withPins(ALIAS_WRITE_RUN), { ...env, ALIAS_INTEGRITY: actual });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`${ALIAS}@${VERSION} is only staged on npm`);
      expect(r.out).toContain("approves it on npmjs.com first");
      expect(r.calls).not.toContain("stage publish");
    });

    test("RED: the staged tarball's sha512 must equal needs.gate.outputs.alias_integrity", () => {
      const { chain, env } = aliasFixtures(`sha512-${"Z".repeat(86)}==`);
      const r = chain.run(chain.withPins(ALIAS_WRITE_RUN), env);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/not the gate's alias_integrity/);
      // No npm read and no npm stage publish: it refused before any npm call.
      expect(r.calls).toBe("");
      // AC2: the failure printed the exact alias restore line for a human, and executed nothing.
      expect(r.out).toContain(restoreLine(ALIAS, "0.6.0"));
      expect(r.out).toContain("nothing was restored automatically");
    });

    test("RED: a failing consumer-side read refuses the alias and never stages it", () => {
      const { chain, actual, env, launcherIntegrity } = aliasFixtures("PLACEHOLDER");
      const green = { ...env, ALIAS_INTEGRITY: actual };
      const failures: Array<[string, Record<string, View>, RegExp]> = [
        [
          "launcher version does not resolve",
          { [`${LAUNCHER}@${VERSION}|version`]: { status: 1, stdout: "" } },
          /consumer-side read of @opum-ai\/context@1\.0\.0 failed/,
        ],
        [
          "launcher version differs",
          { [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: "0.15.1\n" } },
          /does not resolve for a consumer/,
        ],
        [
          "launcher bytes differ",
          { [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `sha512-${"Q".repeat(86)}==\n` } },
          /serves .* not the candidate receipt's/,
        ],
        [
          "launcher latest differs",
          { [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: "0.15.1\n" } },
          /latest is '0\.15\.1', not 1\.0\.0/,
        ],
        [
          "consumer read fails",
          { [`${LAUNCHER}|dist-tags.latest`]: { status: 1, stdout: "" } },
          /consumer-side read of @opum-ai\/context dist-tags\.latest failed/,
        ],
      ];
      for (const [label, over, expected] of failures) {
        chain.clearCalls();
        chain.setViews({
          [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: `${VERSION}\n` },
          [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${launcherIntegrity}\n` },
          [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` },
          ...over,
        });
        const r = chain.run(chain.withPins(ALIAS_WRITE_RUN), green);
        expect(r.code, label).not.toBe(0);
        expect(r.out, label).toMatch(expected);
        expect(r.calls, label).not.toContain("stage publish");
        expect(r.out, label).toContain(restoreLine(ALIAS, "0.6.0"));
      }
    });

    test("green: STAGE_NEEDED=false skips the tarball and stages nothing", () => {
      const { chain, env } = aliasFixtures("PLACEHOLDER");
      const r = chain.run(chain.withPins(ALIAS_WRITE_RUN), { ...env, STAGE_NEEDED: "false" });
      expect(r.code, r.out).toBe(0);
      expect(r.calls).toBe("");
      expect(r.out).toContain("STAGE_NEEDED is false");
    });
  },
);

describeOnPosix(
  "promote token step: platform moves, launcher stage, restore lines and no automatic rollback (AC2)",
  () => {
    const promoteEnv = (chain: ReturnType<typeof makeChain>) => {
      const bytes = Buffer.from("launcher-tarball-bytes\n");
      const actual = chain.writeTarball(`opum-ai-context-${VERSION}.tgz`, bytes);
      return {
        env: {
          VERSION,
          STAGE_NEEDED: "true",
          TARBALL_BASENAME: `opum-ai-context-${VERSION}.tgz`,
          TARBALL_SHA512: actual,
          LAUNCHER_INTEGRITY: actual,
          ALIAS_INTEGRITY: `sha512-${"A".repeat(86)}==`,
          PLATFORM_INTEGRITIES: platformIntegrities(),
          PRIOR_LATEST: priorLatestLines(),
          GITHUB_REPOSITORY: "opum-ai/opum-context",
        },
        actual,
      };
    };

    test("green: checks the six registry integrities, moves the six dist-tags and stages the launcher X", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      const { env } = promoteEnv(chain);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), env);
      expect(r.code, r.out).toBe(0);
      for (const platform of PLATFORMS) {
        const name = `${LAUNCHER}-${platform}`;
        expect(r.calls).toContain(
          `view ${name}@${VERSION} dist.integrity --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
        );
      }
      for (const platform of PLATFORMS) {
        const name = `${LAUNCHER}-${platform}`;
        expect(r.calls).toContain(
          `dist-tag add ${name}@${VERSION} latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
        );
      }
      expect(r.calls).toContain(
        `stage publish ./staging-tarball/opum-ai-context-${VERSION}.tgz --provenance --access public --ignore-scripts --tag latest --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
      );
      expect(r.calls.match(/^dist-tag add /gm) ?? []).toHaveLength(6);
      expect(r.calls).not.toContain("unpublish");
      expect(r.calls).not.toContain("0.0.0");
      expect(r.out).not.toContain("npm dist-tag add");
    });

    test("RED on failure: exact restore lines for all eight are printed and nothing is restored or unpublished", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      chain.failOn([`dist-tag add @opum-ai/context-linux-x64@${VERSION}`]);
      const { env } = promoteEnv(chain);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), env);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("nothing was restored automatically");
      for (const name of ALL_PACKAGES) {
        expect(r.out).toContain(restoreLine(name, name === ALIAS ? "0.6.0" : "0.0.0"));
      }
      // No automatic restore and no unpublish: the executed npm calls never carry a prior version,
      // a restore version, or unpublish.
      expect(r.calls).not.toContain("unpublish");
      expect(r.calls).not.toContain("0.0.0");
      expect(r.calls).not.toContain("0.6.0");
      // The forward moves stop at the failing platform; no stage publish runs after the failure.
      expect(r.calls).not.toContain("stage publish");
      expect(r.calls.match(/^dist-tag add /gm) ?? []).toHaveLength(4);
    });

    test("RED: a registry platform integrity mismatch refuses before any dist-tag move", () => {
      const chain = makeChain();
      chain.setViews({
        ...platformViews(),
        [`${LAUNCHER}-linux-x64@${VERSION}|dist.integrity`]: { status: 0, stdout: `sha512-${"Z".repeat(86)}==\n` },
      });
      const { env } = promoteEnv(chain);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), env);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/registry dist\.integrity .* is not the candidate receipt integrity/);
      expect(r.calls).not.toContain("dist-tag add");
      expect(r.calls).not.toContain("stage publish");
      expect(r.out).toContain(restoreLine(LAUNCHER, "0.0.0"));
    });

    const STAGE_LIST = `stage list ${LAUNCHER} --json --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`;

    test("OCTX-1000: the launcher's staged list is read before the first dist-tag move; another version passes", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      // A version that only starts like X is another version.
      chain.setStaged(LAUNCHER, `[{"version":"0.9.0"},{"version":"${VERSION}0"}]`);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), promoteEnv(chain).env);
      expect(r.code, r.out).toBe(0);
      expect(r.calls.indexOf(STAGE_LIST)).toBeGreaterThan(-1);
      expect(r.calls.indexOf(STAGE_LIST)).toBeLessThan(r.calls.indexOf("dist-tag add"));
    });

    test.each([
      ["X is only staged", `[{"version":"0.9.0"},{"version":"${VERSION}"}]`, "is only staged on npm"],
      ["the answer is not JSON", "npm notice", "did not print a JSON list"],
      ["the answer is not a list", "{}", "did not print a JSON list"],
      ["the answer is empty", "", "did not print a JSON list"],
    ])("OCTX-1000 RED: %s -- refused before any dist-tag move or stage", (_label, staged, message) => {
      const chain = makeChain();
      chain.setViews(platformViews());
      chain.setStaged(LAUNCHER, staged);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), promoteEnv(chain).env);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(message);
      if (message === "is only staged on npm")
        expect(r.out).toContain("rejects it on npmjs.com, then dispatches promote again");
      expect(r.out).toContain(LAUNCHER);
      expect(r.out).toContain("Nothing was promoted.");
      expect(r.calls).not.toContain("dist-tag add");
      expect(r.calls).not.toContain("stage publish");
    });

    test("OCTX-1000 RED: a failing staged-list read refuses before any dist-tag move", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      chain.failOn(["stage list"]);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), promoteEnv(chain).env);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("'npm stage list' failed");
      expect(r.calls).not.toContain("dist-tag add");
    });

    test("OCTX-1000: a platform that is only staged reads as absent and is refused before any dist-tag move", () => {
      const chain = makeChain();
      const views = platformViews();
      delete views[`${LAUNCHER}-linux-x64@${VERSION}|dist.integrity`];
      chain.setViews(views);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), promoteEnv(chain).env);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`${LAUNCHER}-linux-x64@${VERSION}`);
      expect(r.calls).not.toContain("dist-tag add");
      expect(r.calls).not.toContain("stage publish");
    });

    test("RED: a download digest mismatch refuses BEFORE any move or stage", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      const { env } = promoteEnv(chain);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), { ...env, TARBALL_SHA512: `sha512-${"Z".repeat(86)}==` });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/hashes to .* not the plan's/);
      expect(r.calls).toBe("");
      expect(r.out).toContain(restoreLine(LAUNCHER, "0.0.0"));
    });

    test("RED (N4): a tarball matching TARBALL_SHA512 but not LAUNCHER_INTEGRITY refuses before any dist-tag add or stage publish", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      const { env, actual } = promoteEnv(chain);
      const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), {
        ...env,
        TARBALL_SHA512: actual,
        LAUNCHER_INTEGRITY: `sha512-${"Z".repeat(86)}==`,
      });
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/not the gate's launcher_integrity/);
      // Refused before any registry read, any dist-tag add and any stage publish.
      expect(r.calls).toBe("");
      expect(r.calls).not.toContain("dist-tag add");
      expect(r.calls).not.toContain("stage publish");
      // AC2 still holds: the failure prints the restore lines for a human and restores nothing.
      expect(r.out).toContain(restoreLine(LAUNCHER, "0.0.0"));
      expect(r.out).toContain("nothing was restored automatically");
    });

    test("RED: the bind step before the token checks the download digest (red and green)", () => {
      const chain = makeChain();
      const bytes = Buffer.from("bind-me\n");
      const actual = chain.writeTarball(`opum-ai-context-${VERSION}.tgz`, bytes);
      const base = {
        VERSION,
        TARBALL_BASENAME: `opum-ai-context-${VERSION}.tgz`,
        TARBALL_SHA512: actual,
        LAUNCHER_INTEGRITY: actual,
      };
      const green = chain.run(chain.withPins(PROMOTE_BIND_RUN), base);
      expect(green.code, green.out).toBe(0);
      expect(green.out).toContain(`bound opum-ai-context-${VERSION}.tgz ${actual}`);
      const red = chain.run(chain.withPins(PROMOTE_BIND_RUN), {
        ...base,
        TARBALL_SHA512: `sha512-${"Z".repeat(86)}==`,
      });
      expect(red.code).not.toBe(0);
      expect(red.out).toMatch(/hashes to .* not the plan's/);
      // N4: the bind step's own LAUNCHER_INTEGRITY refusal, red when TARBALL_SHA512 matches.
      const redIntegrity = chain.run(chain.withPins(PROMOTE_BIND_RUN), {
        ...base,
        LAUNCHER_INTEGRITY: `sha512-${"Z".repeat(86)}==`,
      });
      expect(redIntegrity.code).not.toBe(0);
      expect(redIntegrity.out).toMatch(/not the gate's launcher_integrity/);
      const aliasBytes = Buffer.from("bind-alias\n");
      const aliasActual = chain.writeTarball(`opum-ai-lore-${VERSION}.tgz`, aliasBytes);
      const aliasGreen = chain.run(chain.withPins(ALIAS_BIND_RUN), {
        VERSION,
        TARBALL_BASENAME: `opum-ai-lore-${VERSION}.tgz`,
        TARBALL_SHA512: aliasActual,
        ALIAS_INTEGRITY: aliasActual,
      });
      expect(aliasGreen.code, aliasGreen.out).toBe(0);
      const aliasRed = chain.run(chain.withPins(ALIAS_BIND_RUN), {
        VERSION,
        TARBALL_BASENAME: `opum-ai-lore-${VERSION}.tgz`,
        TARBALL_SHA512: aliasActual,
        ALIAS_INTEGRITY: `sha512-${"Z".repeat(86)}==`,
      });
      expect(aliasRed.code).not.toBe(0);
      expect(aliasRed.out).toMatch(/not the gate's alias_integrity/);
    });
  },
);

describeOnPosix(
  "setup-node / prelude refusals: BASH_ENV, ENV, NODE_OPTIONS, .npmrc, userconfig and globalconfig",
  () => {
    test("the token step refuses when BASH_ENV, ENV or NODE_OPTIONS is set, before reading a token or running npm", () => {
      for (const [name, value] of [
        ["BASH_ENV", "/tmp/hook.sh"],
        ["ENV", "/dev/null"],
        ["NODE_OPTIONS", "--require /tmp/x.js"],
      ] as const) {
        const chain = makeChain();
        chain.setViews(platformViews());
        const bytes = Buffer.from("launcher\n");
        const actual = chain.writeTarball(`opum-ai-context-${VERSION}.tgz`, bytes);
        const r = chain.run(chain.withPins(PROMOTE_WRITE_RUN), {
          VERSION,
          STAGE_NEEDED: "true",
          TARBALL_BASENAME: `opum-ai-context-${VERSION}.tgz`,
          TARBALL_SHA512: actual,
          LAUNCHER_INTEGRITY: actual,
          PLATFORM_INTEGRITIES: platformIntegrities(),
          PRIOR_LATEST: priorLatestLines(),
          [name]: value,
        });
        expect(r.code, name).toBe(1);
        expect(r.out, name).toMatch(new RegExp(`${name} is set in the credential job`));
        expect(r.calls, name).toBe("");
      }
    });

    test("the prelude refuses .npmrc in the checkout, a home .npmrc, an altered userconfig and a foreign globalconfig", () => {
      const cases: Array<[string, (chain: ReturnType<typeof makeChain>) => void, RegExp]> = [
        [
          ".npmrc in checkout",
          (chain) => writeFileSync(join(chain.root, ".npmrc"), "registry=https://evil.example/\n"),
          /a \.npmrc exists in the working directory/,
        ],
        [
          "~/.npmrc",
          (chain) => writeFileSync(join(chain.home, ".npmrc"), "registry=https://evil.example/\n"),
          /a \.npmrc exists in the home directory/,
        ],
        [
          "altered userconfig",
          (chain) =>
            writeFileSync(
              join(chain.temp, ".npmrc"),
              "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=true",
            ),
          /not exactly setup-node's content/,
        ],
        [
          "foreign globalconfig",
          (chain) => {
            const etc = join(chain.toolcache, "node", "24.24.0", "x64", "etc");
            mkdirSync(etc, { recursive: true });
            writeFileSync(join(etc, "npmrc"), "registry=https://evil.example/\n");
          },
          /globalconfig is in effect/,
        ],
      ];
      for (const [label, setup, expected] of cases) {
        const chain = makeChain();
        setup(chain);
        const r = chain.run(chain.withPins(PROMOTE_BIND_RUN), {
          VERSION,
          TARBALL_BASENAME: `opum-ai-context-${VERSION}.tgz`,
          TARBALL_SHA512: `sha512-${"A".repeat(86)}==`,
          LAUNCHER_INTEGRITY: `sha512-${"A".repeat(86)}==`,
        });
        expect(r.code, label).toBe(1);
        expect(r.out, label).toMatch(expected);
      }
    });

    test("red: the token step refuses an empty/placeholder token before any npm call", () => {
      const chain = makeChain();
      chain.setViews(platformViews());
      const bytes = Buffer.from("launcher\n");
      const actual = chain.writeTarball(`opum-ai-context-${VERSION}.tgz`, bytes);
      const base = {
        VERSION,
        STAGE_NEEDED: "true",
        TARBALL_BASENAME: `opum-ai-context-${VERSION}.tgz`,
        TARBALL_SHA512: actual,
        LAUNCHER_INTEGRITY: actual,
        PLATFORM_INTEGRITIES: platformIntegrities(),
        PRIOR_LATEST: priorLatestLines(),
      };
      const requireToken = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
      const tokenStep = requireToken.jobs.promote.steps.find((step: any) => step.name === TOKEN_NAME);
      for (const token of ["", "undefined", "XXXXX-XXXXX-XXXXX-XXXXX"]) {
        chain.clearCalls();
        const r = chain.run(chain.withPins(tokenStep.run), { ...base, NODE_AUTH_TOKEN: token });
        expect(r.code, token).toBe(2);
        expect(r.out, token).toContain("NPM_STAGE_TOKEN secret is empty");
        expect(r.calls, token).toBe("");
      }
    });
  },
);

describeOnPosix("plan job: the real plan step run texts execute from S (verify, registry plan, bind)", () => {
  function planCandidate(chain: ReturnType<typeof makeChain>) {
    const candidateDir = join(chain.root, "candidate");
    mkdirSync(candidateDir, { recursive: true });
    const integrities: Record<string, string> = {};
    const rows = [];
    for (const name of ALL_PACKAGES) {
      const bytes = Buffer.from(`candidate ${name}@${VERSION}\n`);
      const filename = `${name.replace(/^@/, "").replace("/", "-")}-${VERSION}.tgz`;
      writeFileSync(join(candidateDir, filename), bytes);
      const integrity = integrityOf(bytes);
      integrities[name] = integrity;
      rows.push({ name, version: VERSION, filename, integrity, attestation_id: "att-candidate" });
    }
    const receipt = {
      repository: "opum-ai/opum-context",
      workflow: ".github/workflows/release.yml",
      run_id: 654321,
      run_attempt: 1,
      ref: "refs/heads/dev",
      sha: "b".repeat(40),
      rc: 4,
      tarballs: rows,
    };
    mkdirSync(join(chain.root, "release-candidate-receipt"), { recursive: true });
    writeFileSync(join(chain.root, "release-candidate-receipt", "candidate-receipt.json"), JSON.stringify(receipt));
    symlinkSync(join(ROOT, "scripts"), join(chain.root, "scripts"), "dir");
    return { receipt, integrities };
  }

  function planViews(integrities: Record<string, string>) {
    const views: Record<string, View> = {};
    for (const platform of PLATFORMS) {
      const name = `${LAUNCHER}-${platform}`;
      views[`${name}@${VERSION}|dist.integrity`] = { status: 0, stdout: `${integrities[name]}\n` };
    }
    for (const name of ALL_PACKAGES) {
      views[`${name}|dist-tags.latest`] = { status: 0, stdout: `${name === ALIAS ? "0.6.0" : "0.0.0"}\n` };
    }
    return views;
  }

  test("the plan job's wiring is pinned (checkout at S, outputs, upload only the one tarball)", () => {
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
    const plan = doc.jobs.plan;
    expect(plan.needs).toBe("gate");
    expect(plan.permissions).toEqual({ contents: "read", actions: "read" });
    expect(plan.environment).toBeUndefined();
    const checkout = plan.steps.find((step: any) => String(step.uses ?? "").startsWith("actions/checkout@"));
    expect(checkout.with).toEqual({ ref: "${{ needs.gate.outputs.sha }}", "persist-credentials": false });
    const verify = plan.steps.find((step: any) => String(step.name).startsWith("Verify the stored candidate"));
    expect(verify.env).toEqual({
      VERSION: "${{ needs.gate.outputs.version }}",
      LAUNCHER_VERSION: "${{ needs.gate.outputs.launcher_version }}",
      REPOSITORY: "${{ github.repository }}",
      CANDIDATE_RUN_ID: "${{ needs.gate.outputs.candidate_run_id }}",
      GATE_SHA: "${{ needs.gate.outputs.sha }}",
      RELEASE_SHA: "${{ needs.gate.outputs.release_sha }}",
      ALIAS_INTEGRITY: "${{ needs.gate.outputs.alias_integrity }}",
      LAUNCHER_INTEGRITY: "${{ needs.gate.outputs.launcher_integrity }}",
      LAUNCHER_RC: "${{ inputs.launcher_rc }}",
    });
    const decide = plan.steps.find((step: any) => step.id === "decide");
    expect(decide.env).toEqual({
      PHASE: "${{ inputs.phase }}",
      VERSION: "${{ needs.gate.outputs.version }}",
      LAUNCHER_VERSION: "${{ needs.gate.outputs.launcher_version }}",
      ALIAS_INTEGRITY: "${{ needs.gate.outputs.alias_integrity }}",
      LAUNCHER_INTEGRITY: "${{ needs.gate.outputs.launcher_integrity }}",
    });
    const bind = plan.steps.find((step: any) => step.id === "bind");
    expect(bind.env).toEqual({
      PHASE: "${{ inputs.phase }}",
      VERSION: "${{ needs.gate.outputs.version }}",
      ALIAS_INTEGRITY: "${{ needs.gate.outputs.alias_integrity }}",
      LAUNCHER_INTEGRITY: "${{ needs.gate.outputs.launcher_integrity }}",
    });
    const upload = plan.steps.find((step: any) => step.id === "upload");
    expect(upload.uses).toBe("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
    expect(upload.with).toEqual({
      name: "promotion-tarball",
      path: "${{ steps.bind.outputs.tarball_path }}",
      "if-no-files-found": "error",
      "retention-days": 1,
    });
    expect(upload.if).toBe("steps.decide.outputs.stage_needed == 'true'");
    const recordUpload = plan.steps.find((step: any) => step.with?.name === "promotion-record");
    expect(recordUpload.if).toBe("inputs.phase == 'promote'");
    expect(recordUpload.with.path).toBe("promotion-record.json");
    expect(plan.outputs).toEqual({
      stage_needed: "${{ steps.decide.outputs.stage_needed }}",
      tarball_basename: "${{ steps.bind.outputs.tarball_basename }}",
      tarball_sha512: "${{ steps.bind.outputs.tarball_sha512 }}",
      tarball_artifact_id: "${{ steps.upload.outputs.artifact-id }}",
      platform_integrities: "${{ steps.decide.outputs.platform_integrities }}",
      prior_latest_lines: "${{ steps.decide.outputs.prior_latest_lines }}",
    });
  });

  test("green promote: verify + plan + bind run texts produce the outputs and record the prior latest", () => {
    const chain = makeChain();
    const { integrities } = planCandidate(chain);
    chain.setViews(planViews(integrities));
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
    const stepRun = (prefix: string) => {
      const step = doc.jobs.plan.steps.find((entry: any) => String(entry.name).startsWith(prefix));
      if (!step?.run) throw new Error(`plan step ${prefix} missing`);
      return step.run as string;
    };
    const gateEnv = {
      VERSION,
      LAUNCHER_VERSION: VERSION,
      REPOSITORY: "opum-ai/opum-context",
      CANDIDATE_RUN_ID: "654321",
      GATE_SHA: "b".repeat(40),
      RELEASE_SHA: "b".repeat(40),
      ALIAS_INTEGRITY: integrities[ALIAS] ?? "",
      LAUNCHER_INTEGRITY: integrities[LAUNCHER] ?? "",
      LAUNCHER_RC: "4",
      PHASE: "promote",
    };
    const verify = chain.run(stepRun("Verify the stored candidate"), gateEnv);
    expect(verify.code, verify.out).toBe(0);
    expect(verify.out).toContain("stored candidate");
    expect(verify.out).toContain("eight tarballs re-hashed");
    const out = join(chain.root, "plan-out.txt");
    writeFileSync(out, "");
    const decide = chain.run(stepRun("Plan the promotion"), { ...gateEnv, GITHUB_OUTPUT: out });
    expect(decide.code, decide.out).toBe(0);
    expect(decide.out).toContain('npm dist-tag add "@opum-ai/context-darwin-arm64@0.0.0" latest');
    expect(decide.out).toContain('npm dist-tag add "@opum-ai/lore@0.6.0" latest');
    const outputs = readFileSync(out, "utf8");
    expect(outputs).toContain("stage_needed=true\n");
    expect(outputs).toContain("platform_integrities=@opum-ai/context-darwin-arm64=");
    expect(outputs).toContain("prior_latest_lines<<OCTX865_PRIOR_LATEST_EOF\n");
    expect(outputs).toContain("@opum-ai/lore\t0.6.0");
    expect(readFileSync(join(chain.root, "promotion-record.json"), "utf8")).toContain(
      '"kind": "opum-context.release-promote-record.v1"',
    );
    writeFileSync(out, "");
    const bind = chain.run(stepRun("Bind the tarball"), { ...gateEnv, GITHUB_OUTPUT: out });
    expect(bind.code, bind.out).toBe(0);
    const boundOutputs = readFileSync(out, "utf8");
    expect(boundOutputs).toContain(`tarball_basename=opum-ai-context-${VERSION}.tgz\n`);
    expect(boundOutputs).toContain(`tarball_sha512=${integrities[LAUNCHER]}\n`);
    expect(boundOutputs).toContain(`tarball_path=candidate/opum-ai-context-${VERSION}.tgz\n`);
  });

  test("green alias: the plan consumer read passes and records the alias prior latest; a failing read refuses", () => {
    const chain = makeChain();
    const { integrities } = planCandidate(chain);
    const doc = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
    const decideRun = doc.jobs.plan.steps.find((step: any) => step.id === "decide").run as string;
    const baseEnv = {
      VERSION,
      LAUNCHER_VERSION: VERSION,
      ALIAS_INTEGRITY: integrities[ALIAS] ?? "",
      LAUNCHER_INTEGRITY: integrities[LAUNCHER] ?? "",
      PHASE: "alias",
    };
    chain.setViews({
      [`${LAUNCHER}@${VERSION}|version`]: { status: 0, stdout: `${VERSION}\n` },
      [`${LAUNCHER}@${VERSION}|dist.integrity`]: { status: 0, stdout: `${integrities[LAUNCHER]}\n` },
      [`${LAUNCHER}|dist-tags.latest`]: { status: 0, stdout: `${VERSION}\n` },
      [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "0.6.0\n" },
    });
    const out = join(chain.root, "alias-out.txt");
    writeFileSync(out, "");
    const green = chain.run(decideRun, { ...baseEnv, GITHUB_OUTPUT: out });
    expect(green.code, green.out).toBe(0);
    const outputs = readFileSync(out, "utf8");
    expect(outputs).toContain("stage_needed=true\n");
    expect(outputs).toContain("@opum-ai/lore\t0.6.0");
    // Now make the consumer-side read fail: @opum-ai/context@X answers npm's E404 (absent).
    chain.setViews({
      [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "0.6.0\n" },
    });
    writeFileSync(out, "");
    const red = chain.run(decideRun, { ...baseEnv, GITHUB_OUTPUT: out });
    expect(red.code).not.toBe(0);
    expect(red.out).toMatch(/does not resolve for a consumer/);
    expect(readFileSync(out, "utf8")).toBe("");
  });
});

describeOnPosix(
  "finalize: tag creation, the independent peel gate, latest verification and the failure notice (OCTX-867)",
  () => {
    const FINALIZE_SHA = "b".repeat(40);
    const WRONG_COMMIT = "c".repeat(40);
    const TAG_SHA = "1".repeat(40);
    const finalizeStepRun = (name: string): string => {
      const doc = Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as any;
      const step = doc.jobs.finalize.steps.find((entry: any) => entry.name === name);
      if (!step?.run) throw new Error(`finalize step ${name} is missing a run block`);
      return step.run as string;
    };

    function makeFinalizeWorkspace() {
      const root = mkdtempSync(join(tmpdir(), "octx867-finalize-"));
      made.push(root);
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeHostProgramWrapper(HOST_NODE, join(bin, "node"));
      symlinkSync(join(ROOT, "scripts"), join(root, "scripts"), "dir");
      const config = join(root, "gh-stub");
      mkdirSync(config);
      writeFileSync(join(config, "calls.log"), "");
      const stub = [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        `const config = ${JSON.stringify(config)};`,
        "const args = process.argv.slice(2);",
        'fs.appendFileSync(path.join(config, "calls.log"), args.join(" ") + "\\n");',
        'const fail = (message) => { process.stderr.write(message + "\\n"); process.exit(1); };',
        'if (args[0] !== "api") fail("stub gh: unsupported command " + args[0]);',
        'let method = "GET"; let endpoint = ""; const fields = {};',
        "for (let i = 1; i < args.length; ) {",
        "  const a = args[i];",
        '  if (a === "--method" || a === "-X") { method = args[i + 1]; i += 2; }',
        '  else if (a === "-f" || a === "-F") { const kv = args[i + 1]; const at = kv.indexOf("="); fields[kv.slice(0, at)] = kv.slice(at + 1); i += 2; }',
        '  else if (a === "-H") { i += 2; }',
        "  else { endpoint = a; i += 1; }",
        "}",
        'const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };',
        'const refFile = path.join(config, "ref.json");',
        "const refMatch = /^repos\\/[^/]+\\/[^/]+\\/git\\/ref\\/tags\\/(v.+)$/.exec(endpoint);",
        'if (method === "GET" && refMatch) {',
        '  const ref = "refs/tags/" + refMatch[1];',
        "  const doc = readJson(refFile);",
        '  if (!doc || doc.ref !== ref) fail("gh: Not Found (HTTP 404)");',
        "  process.stdout.write(JSON.stringify(doc)); process.exit(0);",
        "}",
        "const tagReadMatch = /^repos\\/[^/]+\\/[^/]+\\/git\\/tags\\/([0-9a-f]{40})$/.exec(endpoint);",
        'if (method === "GET" && tagReadMatch) {',
        '  const doc = readJson(path.join(config, "tags", tagReadMatch[1] + ".json"));',
        '  if (!doc) fail("gh: Not Found (HTTP 404)");',
        "  process.stdout.write(JSON.stringify(doc)); process.exit(0);",
        "}",
        'if (method === "POST" && /\\/git\\/tags$/.test(endpoint)) {',
        '  const counterFile = path.join(config, "tag-counter");',
        '  const n = Number(fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8") : "0") + 1;',
        "  fs.writeFileSync(counterFile, String(n));",
        '  const sha = n.toString(16).padStart(40, "0");',
        "  const doc = { sha, tag: fields.tag, message: fields.message, object: { type: fields.type, sha: fields.object } };",
        '  fs.mkdirSync(path.join(config, "tags"), { recursive: true });',
        '  fs.writeFileSync(path.join(config, "tags", sha + ".json"), JSON.stringify(doc));',
        "  process.stdout.write(JSON.stringify(doc)); process.exit(0);",
        "}",
        'if (method === "POST" && /\\/git\\/refs$/.test(endpoint)) {',
        '  const doc = { ref: fields.ref, object: { type: "tag", sha: fields.sha } };',
        "  fs.writeFileSync(refFile, JSON.stringify(doc));",
        "  process.stdout.write(JSON.stringify(doc)); process.exit(0);",
        "}",
        'fail("stub gh: unexpected api " + method + " " + endpoint);',
      ].join("\n");
      writeFileSync(join(bin, "gh"), stub);
      chmodSync(join(bin, "gh"), 0o755);
      const path = [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
      const callsPath = join(config, "calls.log");
      return {
        run(script: string, env: Record<string, string> = {}) {
          writeFileSync(join(root, "step.sh"), script);
          const result = Bun.spawnSync({
            cmd: ["/bin/bash", "-e", "step.sh"],
            cwd: root,
            env: { PATH: path, HOME: root, ...env } as Record<string, string>,
          });
          return {
            code: result.exitCode,
            out: result.stdout.toString() + result.stderr.toString(),
            calls: readFileSync(callsPath, "utf8"),
          };
        },
        setRef(ref: { ref: string; object: { type: string; sha: string } }) {
          writeFileSync(join(config, "ref.json"), JSON.stringify(ref));
        },
        addTag(sha: string, object: { type: string; sha: string }) {
          mkdirSync(join(config, "tags"), { recursive: true });
          writeFileSync(join(config, "tags", `${sha}.json`), JSON.stringify({ sha, tag: "v1.0.0", object }));
        },
        clearCalls() {
          writeFileSync(callsPath, "");
        },
      };
    }

    const env = () => ({
      GH_TOKEN: "stub",
      REPOSITORY: "opum-ai/opum-context",
      VERSION,
      SHA: FINALIZE_SHA,
    });

    test("GREEN: an absent tag is created as an annotated tag object + ref at S, then the peel step independently peels to S", () => {
      const ws = makeFinalizeWorkspace();
      const tag = ws.run(finalizeStepRun(FINALIZE_TAG_NAME), env());
      expect(tag.code, tag.out).toBe(0);
      expect(tag.out).toContain(`created annotated tag refs/tags/v${VERSION}`);
      expect(tag.calls).toContain("/git/ref/tags/v1.0.0");
      expect(tag.calls).toContain("/git/tags --method POST");
      expect(tag.calls).toContain("tag=v1.0.0");
      expect(tag.calls).toContain("message=Release v1.0.0");
      expect(tag.calls).toContain(`object=${FINALIZE_SHA}`);
      expect(tag.calls).toContain("type=commit");
      expect(tag.calls).toContain("/git/refs --method POST");
      expect(tag.calls).toContain("ref=refs/tags/v1.0.0");
      expect(tag.calls).not.toMatch(/\bforce\b/i);
      const peel = ws.run(finalizeStepRun(FINALIZE_PEEL_NAME), env());
      expect(peel.code, peel.out).toBe(0);
      expect(peel.out).toContain(`tag refs/tags/v${VERSION} peeled to commit ${FINALIZE_SHA} == S ${FINALIZE_SHA}`);
      expect(peel.out).toContain(`tag ${"0".repeat(39)}1`);
    });

    test("GREEN idempotent: an existing tag peeling to S is accepted with no write", () => {
      const ws = makeFinalizeWorkspace();
      ws.setRef({ ref: `refs/tags/v${VERSION}`, object: { type: "tag", sha: TAG_SHA } });
      ws.addTag(TAG_SHA, { type: "commit", sha: FINALIZE_SHA });
      const tag = ws.run(finalizeStepRun(FINALIZE_TAG_NAME), env());
      expect(tag.code, tag.out).toBe(0);
      expect(tag.out).toContain("already exists and peels to S");
      expect(tag.calls).not.toContain("--method POST");
    });

    test("RED: an existing tag peeling to another commit refuses, and never forces the ref", () => {
      const ws = makeFinalizeWorkspace();
      ws.setRef({ ref: `refs/tags/v${VERSION}`, object: { type: "tag", sha: TAG_SHA } });
      ws.addTag(TAG_SHA, { type: "commit", sha: WRONG_COMMIT });
      const tag = ws.run(finalizeStepRun(FINALIZE_TAG_NAME), env());
      expect(tag.code).not.toBe(0);
      expect(tag.out).toContain(`peels to ${WRONG_COMMIT}`);
      expect(tag.out).toContain("refusing rather than forcing the tag");
      expect(tag.calls).not.toContain("--method POST");
    });

    test("RED/GREEN: the independent peel assertion accepts commit S and refuses another commit or a non-commit", () => {
      const wrong = makeFinalizeWorkspace();
      wrong.setRef({ ref: `refs/tags/v${VERSION}`, object: { type: "tag", sha: TAG_SHA } });
      wrong.addTag(TAG_SHA, { type: "commit", sha: WRONG_COMMIT });
      const red = wrong.run(finalizeStepRun(FINALIZE_PEEL_NAME), env());
      expect(red.code).not.toBe(0);
      expect(red.out).toContain(`peels to commit ${WRONG_COMMIT}`);
      expect(red.out).toContain("not the candidate sha S");
      expect(red.out).toContain("Nothing was released.");
      // Direct-to-commit ref at S (lightweight) is accepted; a tree object is refused.
      const green = makeFinalizeWorkspace();
      green.setRef({ ref: `refs/tags/v${VERSION}`, object: { type: "commit", sha: FINALIZE_SHA } });
      const ok = green.run(finalizeStepRun(FINALIZE_PEEL_NAME), env());
      expect(ok.code, ok.out).toBe(0);
      expect(ok.out).toContain(`peeled to commit ${FINALIZE_SHA} == S ${FINALIZE_SHA}`);
      const nonCommit = makeFinalizeWorkspace();
      nonCommit.setRef({ ref: `refs/tags/v${VERSION}`, object: { type: "tree", sha: FINALIZE_SHA } });
      const redTree = nonCommit.run(finalizeStepRun(FINALIZE_PEEL_NAME), env());
      expect(redTree.code).not.toBe(0);
      expect(redTree.out).toContain("not a commit");
    });

    test("GREEN/RED: the verify-promoted-latest step reads latest + served dist.integrity on all eight and refuses a mismatch", () => {
      const chain = makeChain();
      symlinkSync(join(ROOT, "scripts"), join(chain.root, "scripts"), "dir");
      const names = ALL_PACKAGES;
      const rows = names.map((name, index) => ({
        name,
        version: VERSION,
        filename: `${name.replace(/^@/, "").replace("/", "-")}-${VERSION}.tgz`,
        integrity: `sha512-${String.fromCharCode(65 + index).repeat(86)}==`,
        attestation_id: "att-1",
      }));
      const receipt = {
        repository: "opum-ai/opum-context",
        workflow: ".github/workflows/release.yml",
        run_id: 654321,
        run_attempt: 1,
        ref: "refs/heads/dev",
        sha: FINALIZE_SHA,
        rc: 4,
        tarballs: rows,
      };
      mkdirSync(join(chain.root, "release-candidate-receipt"), { recursive: true });
      writeFileSync(join(chain.root, "release-candidate-receipt", "candidate-receipt.json"), JSON.stringify(receipt));
      const views: Record<string, View> = {};
      for (const row of rows) {
        views[`${row.name}|dist-tags.latest`] = { status: 0, stdout: `${VERSION}\n` };
        views[`${row.name}@${VERSION}|--json`] = {
          status: 0,
          stdout: JSON.stringify({ name: row.name, version: VERSION, dist: { integrity: row.integrity } }),
        };
      }
      chain.setViews(views);
      const stepEnv = {
        VERSION,
        REPOSITORY: "opum-ai/opum-context",
        SHA: FINALIZE_SHA,
        LAUNCHER_RC: "4",
        WAIT_SECONDS: "0",
      };
      const green = chain.run(finalizeStepRun(FINALIZE_LATEST_NAME), stepEnv);
      expect(green.code, green.out).toBe(0);
      expect(green.out.match(/^ok {3}/gm) ?? []).toHaveLength(8);
      expect(green.out).toContain(`verify-promoted-latest: all 8 package(s) at ${VERSION}`);
      const calls = green.calls.trim().split("\n");
      expect(calls).toHaveLength(16);
      for (const name of names) {
        expect(green.calls).toContain(
          `view ${name} dist-tags.latest --prefer-online --userconfig=/dev/null --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
        );
        expect(green.calls).toContain(
          `view ${name}@${VERSION} --json --prefer-online --userconfig=/dev/null --registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/`,
        );
      }
      expect(green.calls).not.toContain("unpublish");
      // RED: one package's latest was not moved.
      chain.setViews({ ...views, [`${ALIAS}|dist-tags.latest`]: { status: 0, stdout: "0.6.0\n" } });
      chain.clearCalls();
      const wrongLatest = chain.run(finalizeStepRun(FINALIZE_LATEST_NAME), stepEnv);
      expect(wrongLatest.code).toBe(1);
      expect(wrongLatest.out).toContain(`FAIL ${ALIAS}@${VERSION} latest="0.6.0"`);
      expect(wrongLatest.out).toContain(`latest reads "0.6.0", expected ${VERSION}`);
      expect(wrongLatest.out).toContain("verify-promoted-latest refused");
      // RED: one package serves different bytes than the candidate receipt.
      const tampered = `sha512-${"Z".repeat(86)}==`;
      chain.setViews({
        ...views,
        [`${LAUNCHER}@${VERSION}|--json`]: {
          status: 0,
          stdout: JSON.stringify({ name: LAUNCHER, version: VERSION, dist: { integrity: tampered } }),
        },
      });
      chain.clearCalls();
      const wrongIntegrity = chain.run(finalizeStepRun(FINALIZE_LATEST_NAME), stepEnv);
      expect(wrongIntegrity.code).toBe(1);
      expect(wrongIntegrity.out).toContain(`FAIL ${LAUNCHER}@${VERSION}`);
      expect(wrongIntegrity.out).toMatch(/served dist\.integrity .* is not the candidate receipt integrity/);
      // RED: an absent/E404 read is a failure, never a pass.
      chain.setViews({ ...views, [`${LAUNCHER}|dist-tags.latest`]: { status: 1, stdout: "" } });
      chain.clearCalls();
      const absent = chain.run(finalizeStepRun(FINALIZE_LATEST_NAME), stepEnv);
      expect(absent.code).toBe(1);
      expect(absent.out).toContain("exited 1");
    });

    test("failure notice: points at the promote dispatch's promotion-record artifact, restores nothing and never unpublishes", () => {
      const ws = makeFinalizeWorkspace();
      const runText = finalizeStepRun(FINALIZE_NOTICE_NAME);
      expect(runText).not.toMatch(/npm\s+unpublish/i);
      const r = ws.run(runText, { VERSION, REPOSITORY: "opum-ai/opum-context" });
      expect(r.code, r.out).toBe(0);
      for (const needle of [
        "finalize failed for 1.0.0",
        "moves no npm dist-tag",
        "restores nothing automatically",
        "nothing is ever unpublished",
        "promotion-record artifact",
        "promotion-record.json",
        "packages[].restore",
        "30-day retention",
        "gh run list --workflow release-promote.yml",
        "gh run download <promote-run-id> --name promotion-record",
      ]) {
        expect(r.out, needle).toContain(needle);
      }
    });
  },
);
