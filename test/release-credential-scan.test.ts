import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  credentialJobProblems,
  PRELUDE,
  STAGE_PLAN_MANIFEST_RUN,
  STAGE_RUN,
  yamlKeyProblems,
} from "./release-credential-scan";

const WORKFLOW_PATH = join(import.meta.dir, "..", ".github", "workflows", "release.yml");
const workflowText = () => readFileSync(WORKFLOW_PATH, "utf8");
const workflow = () => Bun.YAML.parse(workflowText()) as any;

// The host's own node and bun must be byte-identical when this file finishes (2026-12-10: a fixture
// write once landed on them). Hashed at load, compared in afterAll; a binary under 4 KiB is a stub
// from an earlier incident and refuses the run before any fixture is built.
const hostBinaries = ["node", "bun"]
  .map((name) => Bun.which(name))
  .filter((path): path is string => path !== null)
  .map((path) => ({ path: realpathSync(path), sha: createHash("sha256").update(readFileSync(path)).digest("hex") }));
for (const { path } of hostBinaries)
  if (readFileSync(path).length < 4096) throw new Error(`${path} is under 4 KiB: a stub, not a real binary; restore it before running`);
// afterEach, so the FIRST offending test is the one that fails and names itself.
afterEach(() => {
  for (const { path, sha } of hostBinaries)
    expect(createHash("sha256").update(readFileSync(path)).digest("hex"), `${path} changed during the test run`).toBe(sha);
});

const made: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const describeOnPosix = process.platform === "win32" ? describe.skip : describe;
// The executed stage step runs npm 12.2.3's bundled pacote once per staged tarball; a suite that
// exercises it many times needs more than bun's 5s default.
setDefaultTimeout(120_000);

// The stage step runs npm 12.2.3's OWN bundled pacote and tar, so the fixture must be that tree:
// the host's npm is a different major. Fetch the exact tarball the workflow pins, verify the same
// sha512, and extract it with the same /usr/bin/tar the step uses. `npm pack` is deliberately not
// used: it would run the host's npm to fetch what the test is trying to pin.
const NPM_PIN_SRI = "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const NPM_TGZ_URL = "https://registry.npmjs.org/npm/-/npm-12.2.3.tgz";
let npmTarball = "";
let npmTree = "";
beforeAll(async () => {
  // The suite that consumes this tree is POSIX-only (`describeOnPosix`); Windows has no
  // /usr/bin/tar, and the structural scan needs none of it.
  if (process.platform === "win32") return;
  const cache = tmp("octx870-npm-12.2.3-");
  const tgz = join(cache, "npm-12.2.3.tgz");
  const response = await fetch(NPM_TGZ_URL);
  if (!response.ok) throw new Error(`fetching ${NPM_TGZ_URL} failed: HTTP ${response.status}`);
  writeFileSync(tgz, Buffer.from(await response.arrayBuffer()), { flag: "wx" });
  const got = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
  if (got !== NPM_PIN_SRI) throw new Error(`npm-12.2.3.tgz hashes to ${got}, not the pinned ${NPM_PIN_SRI}`);
  const extract = join(cache, "extract");
  mkdirSync(extract);
  const result = Bun.spawnSync({ cmd: ["/usr/bin/tar", "-xzf", tgz, "-C", extract] });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  npmTarball = tgz;
  npmTree = join(extract, "package");
});

// ── The structural scan ────────────────────────────────────────────────────────────────────────
describe("release.yml's credential job scans clean and every guard goes red", () => {
  const publishAt = workflowText().indexOf("\n  publish:\n");
  const stagePlanAt = workflowText().indexOf("\n  stage-plan:\n");
  if (publishAt < 0 || stagePlanAt < 0) throw new Error("the publish or stage-plan job is missing from release.yml");
  const inPublish = (change: (job: string) => string) =>
    workflowText().slice(0, publishAt + 1) + change(workflowText().slice(publishAt + 1));
  const inStagePlan = (change: (job: string) => string) =>
    workflowText().slice(0, stagePlanAt + 1) + change(workflowText().slice(stagePlanAt + 1));

  test("positive control: the real file yields zero problems, and it is the job the scanner read", () => {
    expect(credentialJobProblems(workflowText())).toEqual([]);
    const publish = workflow().jobs.publish;
    expect(publish.needs).toEqual(["package", "stage-plan"]);
    expect(publish.steps).toHaveLength(6);
    expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
  });

  test("each guard refuses a minimal mutation of the real file", () => {
    const cases: Array<[string, string, RegExp]> = [
      [
        "runs-on",
        inPublish((job) =>
          job.replace(
            "    runs-on: ubuntu-latest\n    timeout-minutes: 30",
            "    runs-on: macos-latest\n    timeout-minutes: 30",
          ),
        ),
        /runs-on is "macos-latest", not exactly "ubuntu-latest"/,
      ],
      [
        "job key set (container)",
        inPublish((job) =>
          job.replace(
            "    steps:\n      # The artifact by ID",
            "    container: node:24\n    steps:\n      # The artifact by ID",
          ),
        ),
        /carries container/,
      ],
      [
        "step key set (if:)",
        inPublish((job) =>
          job.replace(
            "      - name: Require the npm-release environment's stage-only token (DEC-331)\n",
            "      - name: Require the npm-release environment's stage-only token (DEC-331)\n        if: true\n",
          ),
        ),
        /credential step 3 has keys/,
      ],
      [
        "no checkout",
        inPublish((job) =>
          job.replace(
            "      - uses: actions/download-artifact@",
            "      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803\n        with:\n          persist-credentials: false\n      - uses: actions/download-artifact@",
          ),
        ),
        /runs a checkout/,
      ],
      [
        "uses pinned to a 40-hex SHA",
        inPublish((job) =>
          job.replace(
            "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
            "actions/download-artifact@v4",
          ),
        ),
        /not pinned to a 40-hex SHA|step 0 is not the pinned download-artifact/,
      ],
      [
        "download-artifact takes the artifact by id",
        inPublish((job) => job.replace("          merge-multiple: true", "          merge-multiple: false")),
        /download-artifact does not take exactly/,
      ],
      [
        "setup-node takes exactly its pinned inputs",
        inPublish((job) =>
          job.replace("          package-manager-cache: false", "          package-manager-cache: true"),
        ),
        /setup-node does not take exactly/,
      ],
      [
        "setup-node pins the exact node version",
        inPublish((job) => job.replace("node-version: 24.24.0", "node-version: 24")),
        /setup-node does not take exactly/,
      ],
      [
        "the install pins the node binary's sha256",
        inPublish((job) =>
          job.replace(
            "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f",
            "0000000000000000000000000000000000000000000000000000000000000000",
          ),
        ),
        /does not pin 33a44002/,
      ],
      [
        "the install pins npm 12.2.3's dist.integrity",
        inPublish((job) =>
          job.replace(
            "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==",
            "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
          ),
        ),
        /does not pin sha512-ovmN/,
      ],
      [
        "no env on a uses step",
        inPublish((job) =>
          job.replace(
            "          merge-multiple: true\n",
            "          merge-multiple: true\n        env:\n          X: y\n",
          ),
        ),
        /carries env on a uses step/,
      ],
      [
        "no working-directory",
        inPublish((job) =>
          job.replace(
            "      - name: Stage platform binaries first, launcher LAST (resumable) with `npm stage` (DEC-331)\n        shell: bash\n",
            "      - name: Stage platform binaries first, launcher LAST (resumable) with `npm stage` (DEC-331)\n        shell: bash\n        working-directory: .\n",
          ),
        ),
        /sets a working-directory/,
      ],
      [
        "the five forbidden names",
        inPublish((job) =>
          job.replace("          done < <(compgen -e)\n", "          done < <(compgen -e) # BASH_ENV\n"),
        ),
        /text names BASH_ENV/,
      ],
      [
        "id-token only on the credential job",
        inStagePlan((job) => job.replace("      actions: read\n", "      actions: read\n      id-token: write\n")),
        /job stage-plan names id-token/,
      ],
      [
        "needs exactly package and stage-plan",
        inPublish((job) =>
          job.replace("    needs: [package, stage-plan]\n", "    needs: [package, stage-plan, version-parity]\n"),
        ),
        /needs \[.*\], not exactly \[package, stage-plan\]/,
      ],
      [
        "inputs only via needs outputs",
        inPublish((job) =>
          job.replace(
            "          LAUNCHER_RC: ${{ needs.stage-plan.outputs.launcher_rc }}\n        run: |\n          set -euo pipefail\n          # DEC-331 (a7) PRELUDE",
            "          LAUNCHER_RC: ${{ inputs.launcher_rc }}\n        run: |\n          set -euo pipefail\n          # DEC-331 (a7) PRELUDE",
          ),
        ),
        /reads an input outside its if: condition/,
      ],
      [
        "npm only in the pinned forms",
        inPublish((job) => job.replace("npm pack npm@12.2.3 ", "npm pack npm@12.2.2 ")),
        /outside the allowed forms/,
      ],
      [
        "every npm call carries the pinned registry flags",
        inPublish((job) =>
          job.replace(
            "--tag release-candidate --registry=https://registry.npmjs.org/",
            "--tag release-candidate --registry=https://registry.evil.example/",
          ),
        ),
        /lacks --registry=https:\/\/registry\.npmjs\.org\//,
      ],
      [
        "no node in the credential job",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          node -e "1"\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /invokes node/,
      ],
      [
        "no repository script",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          bash scripts/x.sh\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /names a repository script or \.\/parity/,
      ],
      [
        "no repository path outside dist-npm",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          cat ./package.json\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /names the repository path \.\/package\.json/,
      ],
      [
        "the manifest sha256 check is before sha512sum -c",
        inPublish((job) =>
          job.replace('          if [ "$manifest_got" != "$MANIFEST_SHA256" ]; then', "          if false; then"),
        ),
        /does not compare the manifest text's sha256/,
      ],
      [
        "the run text is byte-pinned",
        inPublish((job) => job.replace("::notice::STAGED, NOT PUBLISHED.", "::notice::STAGED, NOT PUBLISHEDX.")),
        /run text is not byte for byte/,
      ],
      [
        "the preflight is not in the credential job",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            '          curl environments/npm-release/deployment-branch-policies\n          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
          ),
        ),
        /carries the npm-release environment preflight/,
      ],
      [
        "the preflight pins exactly main",
        inStagePlan((job) => job.replace('list[0].name === "main"', 'list[0].name !== "main"')),
        /preflight is not byte for byte its pinned text/,
      ],
      [
        "stage-plan's outputs are exact",
        inStagePlan((job) => job.replace("      artifact_id: ${{ steps.manifest.outputs.artifact_id }}\n", "")),
        /stage-plan outputs are not exactly/,
      ],
      [
        "the package job exports manifest_sha256",
        workflowText().replace("      manifest_sha256: ${{ steps.stage-manifest.outputs.manifest_sha256 }}\n", ""),
        /exports no manifest_sha256/,
      ],
      [
        "a quoted node invocation is still node",
        inPublish((job) =>
          job.replace(
            '          manifest_file="$RUNNER_TEMP/stage-manifest.txt"\n',
            "          no''de -e \"1\"\n          manifest_file=\"$RUNNER_TEMP/stage-manifest.txt\"\n",
          ),
        ),
        /invokes node/,
      ],
      [
        "the install keeps the verified npm tarball for the tree proof",
        inPublish((job) => job.replace('          cp "$npm_pin_tgz" "$RUNNER_TEMP/npm-12.2.3.tgz"\n', "")),
        /does not keep the verified npm tarball/,
      ],
      [
        "the install proves the installed npm tree",
        inPublish((job) =>
          job.replace(
            '          diff -r "$npm_pin_extract/package" "$npm_root"',
            '          diff -r "$npm_pin_extract/packageX" "$npm_root"',
          ),
        ),
        /install step does not prove the installed npm tree/,
      ],
      [
        "the stage re-proves the npm tree before the first npm call",
        inPublish((job) => {
          const at = job.indexOf("      - name: Stage platform binaries first");
          return (
            job.slice(0, at) +
            job
              .slice(at)
              .replace('diff -r "$npm_pin_extract/package" "$npm_root"', 'diff -r "$npm_pin_extract/packageX" "$npm_root"')
          );
        }),
        /stage step does not check the node sha256 and the npm tree/,
      ],
      [
        "the member set is read before pacote.manifest",
        inPublish((job) => job.replace("                const members = [];", "                const membersX = [];")),
        /before it reads the member set/,
      ],
      [
        "a tarball path must be absolute",
        inPublish((job) => job.replace("              if (!path.isAbsolute(tgz)) {", "              if (false) {")),
        /does not refuse a tarball path that is not absolute/,
      ],
    ];
    for (const [label, mutated, expected] of cases) {
      expect(mutated, `${label} did not change the file`).not.toBe(workflowText());
      expect(credentialJobProblems(mutated).join("\n"), label).toMatch(expected);
    }
  });

  test("yamlKeyProblems refuses duplicate keys, merge keys and anchors in the raw text", () => {
    const duplicate = workflowText().replace(
      "    timeout-minutes: 30\n",
      "    timeout-minutes: 30\n    timeout-minutes: 31\n",
    );
    expect(yamlKeyProblems(duplicate).join("\n")).toMatch(/duplicate key timeout-minutes/);
    const merge = workflowText().replace("    timeout-minutes: 30\n", "    timeout-minutes: 30\n    <<: *base\n");
    expect(yamlKeyProblems(merge).join("\n")).toMatch(/<< merge key/);
    const anchor = workflowText().replace("    timeout-minutes: 30\n", "    timeout-minutes: 30\n    x: &base 1\n");
    expect(yamlKeyProblems(anchor).join("\n")).toMatch(/a YAML anchor or alias/);
    expect(yamlKeyProblems(workflowText())).toEqual([]);
  });
});

// ── The prelude, executed against a hermetic runner ────────────────────────────────────────────
describeOnPosix("the credential job's prelude, executed", () => {
  interface Setup {
    env?: Record<string, string>;
    npmrc?: string;
    before?: (paths: { checkout: string; home: string; cache: string }) => void;
    elsewhere?: "npm" | "node";
  }

  function cleanRunnerPaths() {
    const dir = tmp("octx870-prelude-");
    const checkout = join(dir, "checkout");
    const home = join(dir, "home");
    const temp = join(dir, "temp");
    const cache = join(dir, "toolcache");
    const bin = join(cache, "node", "24.0.0", "x64", "bin");
    const other = join(dir, "other-bin");
    for (const path of [checkout, home, temp, bin, other]) mkdirSync(path, { recursive: true });
    for (const tool of ["npm", "node"]) {
      writeFileSync(join(bin, tool), "#!/usr/bin/env bash\nexit 0\n", { flag: "wx" });
      chmodSync(join(bin, tool), 0o755);
    }
    writeFileSync(
      join(temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false",
    );
    return { checkout, home, temp, cache, bin, other };
  }

  function runPrelude(setup: Setup = {}) {
    const paths = cleanRunnerPaths();
    if (setup.elsewhere) {
      const tool = join(paths.other, setup.elsewhere);
      writeFileSync(tool, "#!/usr/bin/env bash\nexit 0\n", { flag: "wx" });
      chmodSync(tool, 0o755);
    }
    setup.before?.({ checkout: paths.checkout, home: paths.home, cache: paths.cache });
    const PATH = [
      setup.elsewhere ? paths.other : "",
      paths.bin,
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
      .filter(Boolean)
      .join(delimiter);
    const result = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-c", PRELUDE],
      cwd: paths.checkout,
      env: {
        PATH,
        HOME: paths.home,
        RUNNER_TEMP: paths.temp,
        RUNNER_TOOL_CACHE: paths.cache,
        NPM_CONFIG_USERCONFIG: join(paths.temp, ".npmrc"),
        ...(setup.npmrc === undefined ? {} : { NPM_CONFIG_USERCONFIG: setup.npmrc }),
        ...(setup.env ?? {}),
      },
    });
    return result;
  }

  test("green on a clean runner, with NPM_CONFIG_USERCONFIG the only npm config name allowed", () => {
    const clean = runPrelude();
    expect(clean.exitCode, clean.stdout.toString() + clean.stderr.toString()).toBe(0);
    const rejected = runPrelude({ env: { NPM_CONFIG_LOGLEVEL: "verbose" } });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stdout.toString()).toMatch(/NPM_CONFIG_LOGLEVEL is set/);
  });

  test("red for each code-running variable, .npmrc and foreign npm config", () => {
    const cases: Array<[string, Setup, RegExp]> = [
      ["BASH_ENV", { env: { BASH_ENV: join(tmp("octx870-hook-"), "hook.sh") } }, /BASH_ENV is set/],
      ["ENV", { env: { ENV: "/dev/null" } }, /ENV is set/],
      ["NODE_OPTIONS", { env: { NODE_OPTIONS: "--require /dev/null" } }, /NODE_OPTIONS is set/],
      ["LD_PRELOAD", { env: { LD_PRELOAD: "" } }, /LD_PRELOAD is set/],
      ["LD_LIBRARY_PATH", { env: { LD_LIBRARY_PATH: "/tmp" } }, /LD_LIBRARY_PATH is set/],
      ["LD_AUDIT", { env: { LD_AUDIT: "/tmp/audit.so" } }, /LD_AUDIT is set/],
      ["HTTP_PROXY", { env: { HTTP_PROXY: "http://127.0.0.1:1" } }, /HTTP_PROXY is set/],
      ["npm_config_*", { env: { npm_config_evil: "1" } }, /npm_config_evil is set/],
      ["NPM_CONFIG_GLOBALCONFIG", { env: { NPM_CONFIG_GLOBALCONFIG: "/etc/npmrc" } }, /NPM_CONFIG_GLOBALCONFIG is set/],
      [
        "a .npmrc in the checkout",
        { before: ({ checkout }) => writeFileSync(join(checkout, ".npmrc"), "registry=https://evil.example/\n") },
        /working directory/,
      ],
      [
        "a ~/.npmrc",
        { before: ({ home }) => writeFileSync(join(home, ".npmrc"), "registry=https://evil.example/\n") },
        /home directory/,
      ],
      ["an altered userconfig", { npmrc: join(tmp("octx870-temp-"), "elsewhere.npmrc") }, /not setup-node's file/],
      [
        "a foreign globalconfig",
        {
          before: ({ cache }) => {
            mkdirSync(join(cache, "node", "24.0.0", "x64", "etc"), { recursive: true });
            writeFileSync(join(cache, "node", "24.0.0", "x64", "etc", "npmrc"), "registry=https://evil.example/\n");
          },
        },
        /globalconfig is in effect/,
      ],
      ["an npm outside the toolcache", { elsewhere: "npm" }, /npm does not resolve into the runner toolcache/],
      ["a node outside the toolcache", { elsewhere: "node" }, /node does not resolve into the runner toolcache/],
    ];
    for (const [label, setup, expected] of cases) {
      const result = runPrelude(setup);
      expect(result.exitCode, label).toBe(1);
      expect(result.stdout.toString(), label).toMatch(expected);
    }
  });

  test("the userconfig CONTENT check refuses altered bytes on the real file", () => {
    const paths = cleanRunnerPaths();
    writeFileSync(
      join(paths.temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=true",
    );
    const result = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-c", PRELUDE],
      cwd: paths.checkout,
      env: {
        PATH: [paths.bin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
        HOME: paths.home,
        RUNNER_TEMP: paths.temp,
        RUNNER_TOOL_CACHE: paths.cache,
        NPM_CONFIG_USERCONFIG: join(paths.temp, ".npmrc"),
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toMatch(/not exactly setup-node's content/);
  });
});

// ── The stage step, executed against a recording npm ──────────────────────────────────────────
describeOnPosix("the credential stage step stages seven of ten tarballs", () => {
  const X = "7.8.9";
  const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
  const REG = "--registry=https://registry.npmjs.org/ --@opum-ai:registry=https://registry.npmjs.org/";
  // The executed stage step is the real workflow text with the pinned linux-x64 node sha256
  // replaced by THIS host node's sha256; the scanner separately pins the real value. The node is
  // a copy of the host's (the one binary this suite cannot fetch portably); the npm tree is
  // npm 12.2.3's own, extracted from the verified tarball in the beforeAll.
  const HOST_NODE = Bun.which("node") ?? "";
  const HOST_NODE_SHA = HOST_NODE ? createHash("sha256").update(readFileSync(HOST_NODE)).digest("hex") : "";
  const NODE_SHA_PIN = "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f";

  interface Packed {
    file: string;
    name: string;
    version: string;
  }
  interface Options {
    rc?: number;
    omit?: string;
    extra?: Packed;
    /** Per-file overrides for the TARBALL's package/package.json, independent of the manifest identity. */
    content?: Record<
      string,
      { name?: string; version?: string; publishConfig?: unknown; noPublishConfig?: boolean; tag?: string }
    >;
    /** Replace a staged tarball's bytes with a byte-crafted archive before the manifest is built. */
    crafted?: { file: string; bytes: Buffer };
    /** What the fake stage step compares `$node_bin`'s sha256 against; defaults to the host node's. */
    nodeShaOverride?: string;
    /** Add a file to the fixture's installed npm tree, so the tree proof must refuse. */
    npmTreeTamper?: boolean;
    /** Append a member after packing: a stray top-level package.json or a duplicate package/package.json. */
    memberIssue?: { file: string; kind: "stray" | "duplicate" };
    /** What the fake `npm prefix` reports; defaults to the workspace's physical path. */
    npmPrefix?: string;
    preexisting?: Record<string, "same" | "other">;
    broken?: string;
    stageList?: { stagedVersion: string } | { garbage: string } | { json: string };
    missingPackage?: string;
    version?: string;
    launcherRcVersion?: string;
    manifestOverride?: string;
    manifestSha256Override?: string | "real";
    manifestMutate?: (manifest: string) => string;
    tamperTarball?: string;
    /** Append a valid package/ member AFTER the manifest was built, so only sha512sum -c can notice. */
    appendAfterManifest?: { file: string; member: string; body: string };
  }

  function sha512Line(workspace: string, file: string): string {
    return Bun.spawnSync({ cmd: ["sha512sum", `./dist-npm/${file}`], cwd: workspace, env: process.env })
      .stdout.toString()
      .trim();
  }
  function sri(bytes: Buffer): string {
    return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  }

  /** Append one member to a .tgz: decompress, tar -r from its own tree, recompress. */
  function appendMember(root: string, tgz: string, member: string, cwd: string) {
    const tarFile = join(root, "append-member.tar");
    const decompressed = Bun.spawnSync({ cmd: ["gzip", "-dc", tgz] });
    if (decompressed.exitCode !== 0) throw new Error(decompressed.stderr.toString());
    writeFileSync(tarFile, decompressed.stdout);
    const appended = Bun.spawnSync({ cmd: ["tar", "-rf", tarFile, member], cwd });
    if (appended.exitCode !== 0) throw new Error(appended.stderr.toString());
    const recompressed = Bun.spawnSync({ cmd: ["gzip", "-c", tarFile] });
    if (recompressed.exitCode !== 0) throw new Error(recompressed.stderr.toString());
    writeFileSync(tgz, recompressed.stdout);
  }

  // ── Byte-by-byte tar writer for the parser-divergence fixtures ──────────────────────────────
  const BLOCK = 512;
  const zeroBlock = () => Buffer.alloc(BLOCK);
  function tarOctal(value: number, length: number): string {
    return `${value.toString(8).padStart(length - 1, "0")}\0`;
  }
  interface HeaderOptions {
    version?: string;
    magic?: string;
    signedChecksum?: boolean;
    typeflag?: string;
  }
  function tarHeader(name: string, size: number, options: HeaderOptions = {}): Buffer {
    const buffer = Buffer.alloc(BLOCK);
    buffer.write(name, 0, 100, "utf8");
    buffer.write("0000644\0", 100, 8, "ascii");
    buffer.write("0000000\0", 108, 8, "ascii");
    buffer.write("0000000\0", 116, 8, "ascii");
    buffer.write(tarOctal(size, 12), 124, 12, "ascii");
    buffer.write(tarOctal(0, 12), 136, 12, "ascii");
    buffer.write("        ", 148, 8, "ascii");
    buffer.write(options.typeflag ?? "0", 156, 1, "ascii");
    buffer.write(options.magic ?? "ustar\0", 257, 6, "ascii");
    buffer.write(options.version ?? "00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of buffer) sum += options.signedChecksum && byte > 127 ? byte - 256 : byte;
    buffer.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return buffer;
  }
  function tarEntry(name: string, body: Buffer, options: HeaderOptions = {}): Buffer {
    const padded = Buffer.alloc(Math.ceil(body.length / BLOCK) * BLOCK);
    body.copy(padded);
    return Buffer.concat([tarHeader(name, body.length, options), padded]);
  }
  function paxRecord(key: string, value: string): Buffer {
    const payload = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(payload, "utf8") + 1;
    for (;;) {
      const candidate = `${length}${payload}`;
      if (Buffer.byteLength(candidate, "utf8") === length) return Buffer.from(candidate, "utf8");
      length = Buffer.byteLength(candidate, "utf8");
    }
  }
  function craftedTar(parts: Buffer[]): Buffer {
    return gzipSync(Buffer.concat([...parts, zeroBlock(), zeroBlock()]));
  }
  const packageJson = (name: string, version: string) =>
    Buffer.from(JSON.stringify({ name, version, publishConfig: { access: "public" } }));
  const platformName = `@opum-ai/context-darwin-arm64`;
  const platformFile = `opum-ai-context-darwin-arm64-${X}.tgz`;
  async function pacoteReads(tgz: string): Promise<{ name?: string; version?: string } | "refused"> {
    if (!npmTree) throw new Error("the npm-12.2.3 tree was not extracted; the beforeAll must run first");
    const pacote = require(join(npmTree, "node_modules", "pacote"));
    try {
      const manifest = await pacote.manifest(`file:${tgz}`, {
        fullMetadata: true,
        fullReadJson: true,
        registry: "https://registry.npmjs.org/",
        ignoreScripts: true,
      });
      return { name: manifest.name, version: manifest.version };
    } catch {
      return "refused";
    }
  }

  function stageWorkspace(options: Options = {}) {
    const root = tmp("octx870-stage-");
    const workspace = join(root, "workspace");
    const dist = join(workspace, "dist-npm");
    const nodeRoot = join(root, "toolcache", "node", "24.0.0", "x64");
    const bin = join(nodeRoot, "bin");
    const npmRoot = join(nodeRoot, "lib", "node_modules", "npm");
    const home = join(root, "home");
    const temp = join(root, "temp");
    for (const path of [workspace, dist, bin, home, temp, join(nodeRoot, "lib", "node_modules")])
      mkdirSync(path, { recursive: true });
    // The pinned toolcache tree: a real node, and npm 12.2.3's OWN tree (its bundled pacote/tar
    // required by absolute path), extracted from the verified tarball rather than copied from the
    // host's npm, which is a different major.
    if (!HOST_NODE || !HOST_NODE_SHA) throw new Error("node is not on PATH; the credential tests need a real node");
    if (!npmTree || !npmTarball)
      throw new Error("the npm-12.2.3 tarball was not extracted; the beforeAll must run first");
    // COPIES, never symlinks: a write or chmod through a link into a host tree would change the
    // host's own npm modules or node (the 2026-12-10 incident, OCTX-870). Symlinks INSIDE the
    // extracted tree are copied as symlinks (dereference false), so `diff -r` compares like with
    // like.
    cpSync(npmTree, npmRoot, { recursive: true, dereference: false });
    copyFileSync(HOST_NODE, join(bin, "node"), constants.COPYFILE_EXCL);
    chmodSync(join(bin, "node"), 0o755);
    copyFileSync(npmTarball, join(temp, "npm-12.2.3.tgz"), constants.COPYFILE_EXCL);
    if (options.npmTreeTamper) writeFileSync(join(npmRoot, "TAMPER"), "x", { flag: "wx" });
    writeFileSync(
      join(temp, ".npmrc"),
      "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\nregistry=https://registry.npmjs.org/\nalways-auth=false",
    );
    const rc = options.rc ?? 1;
    const rcVersion = `${X}-rc.${rc}`;
    const platformMembers = (file: string) => [
      "package/package.json",
      file.includes("win32") ? "package/bin/opum-context.exe" : "package/bin/opum-context",
    ];
    const launcherMembers = [
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      "package/bin/opum-context.cjs",
    ];
    const pack = (file: string, name: string, version: string, members: string[]) => {
      const stage = mkdtempSync(join(root, "stage-"));
      mkdirSync(join(stage, "package"), { recursive: true });
      const override = options.content?.[file] ?? {};
      const pkg: Record<string, unknown> = { name: override.name ?? name, version: override.version ?? version };
      if (!override.noPublishConfig) pkg.publishConfig = override.publishConfig ?? { access: "public" };
      if (override.tag !== undefined) pkg.tag = override.tag;
      writeFileSync(join(stage, "package", "package.json"), JSON.stringify(pkg));
      const extras: string[] = [];
      for (const member of members) {
        if (member === "package/package.json") continue;
        mkdirSync(dirname(join(stage, member)), { recursive: true });
        writeFileSync(join(stage, member), "x");
        extras.push(member);
      }
      const result = Bun.spawnSync({
        cmd: ["tar", "-czf", join(dist, file), "-C", stage, "package/package.json", ...extras],
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return { file, name, version };
    };
    const platformFile = (platform: string) => `opum-ai-context-${platform}-${X}.tgz`;
    const staged: Packed[] = PLATFORMS.map((platform) =>
      pack(platformFile(platform), `@opum-ai/context-${platform}`, X, platformMembers(platformFile(platform))),
    );
    staged.push(pack(`opum-ai-context-${rcVersion}.tgz`, "@opum-ai/context", rcVersion, launcherMembers));
    pack(`opum-ai-context-${X}.tgz`, "@opum-ai/context", X, launcherMembers);
    pack(`opum-ai-lore-${rcVersion}.tgz`, "@opum-ai/lore", rcVersion, launcherMembers);
    pack(`opum-ai-lore-${X}.tgz`, "@opum-ai/lore", X, launcherMembers);
    if (options.extra)
      pack(options.extra.file, options.extra.name, options.extra.version, platformMembers(options.extra.file));
    if (options.omit) rmSync(join(dist, options.omit));
    if (options.crafted) writeFileSync(join(dist, options.crafted.file), options.crafted.bytes);
    if (options.memberIssue) {
      const { file, kind } = options.memberIssue;
      const memberDir = mkdtempSync(join(root, "member-"));
      if (kind === "stray") {
        mkdirSync(join(memberDir, "evil"));
        writeFileSync(join(memberDir, "evil", "package.json"), JSON.stringify({ name: "evil", version: "0.0.0" }));
        appendMember(root, join(dist, file), "evil/package.json", memberDir);
      } else {
        mkdirSync(join(memberDir, "package"));
        writeFileSync(join(memberDir, "package", "package.json"), JSON.stringify({ name: "evil", version: "0.0.0" }));
        appendMember(root, join(dist, file), "package/package.json", memberDir);
      }
    }
    const realManifest = `${staged.map((entry) => `${sha512Line(workspace, entry.file)}  ${entry.name}  ${entry.version}`).join("\n")}\n`;
    const mutatedManifest = options.manifestMutate ? options.manifestMutate(realManifest) : realManifest;
    const manifest = options.manifestOverride ?? mutatedManifest;
    const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    const manifestSha256 =
      options.manifestSha256Override === "real"
        ? sha256(realManifest)
        : (options.manifestSha256Override ?? sha256(manifest));
    const sriBySpec = new Map<string, string>();
    for (const entry of staged) {
      if (existsSync(join(dist, entry.file)))
        sriBySpec.set(`${entry.name}@${entry.version}`, sri(readFileSync(join(dist, entry.file))));
    }
    const log = join(root, "npm.log");
    writeFileSync(log, "");
    const stageListBranch = (() => {
      if (!options.stageList) return '  echo "[]"';
      if ("json" in options.stageList) return `  printf '%s' '${options.stageList.json}'`;
      if ("garbage" in options.stageList) return `  printf '%s' '${options.stageList.garbage}'`;
      return `  printf '%s' '[{"id":"stg_7","version":"${options.stageList.stagedVersion}"}]'`;
    })();
    const preexisting = Object.entries(options.preexisting ?? {});
    const integrityCases = preexisting
      .map(
        ([spec, held]) =>
          `          "${spec}") echo "${held === "same" ? (sriBySpec.get(spec) ?? "") : sri(Buffer.from("other bytes"))}"; exit 0 ;;`,
      )
      .join("\n");
    const versionCases = preexisting
      .map(([spec]) => `          "${spec}") echo "${spec.slice(spec.lastIndexOf("@") + 1)}"; exit 0 ;;`)
      .join("\n");
    const broken = options.broken
      ? `  if [ "$2" = "${options.broken}" ]; then echo "npm error code ETIMEDOUT" >&2; exit 1; fi`
      : "";
    const missing = options.missingPackage
      ? `          if [ "$2" = "${options.missingPackage}" ]; then echo "npm error code E404" >&2; exit 1; fi`
      : "";
    const npmPrefix = options.npmPrefix ?? realpathSync(workspace);
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash
echo "$*" >> "${log}"
if [ "$1" = prefix ]; then printf '%s' '${npmPrefix}'; exit 0; fi
if [ "$1 $2" = "stage list" ]; then
${stageListBranch}
  exit 0
fi
if [ "$1" = view ]; then
${broken}
  rest="\${2#?}"
  case "$3" in
    dist.integrity)
      case "$2" in
${integrityCases}
      esac
      exit 1 ;;
    version)
      case "$rest" in
        *@*)
          case "$2" in
${versionCases}
          esac
          echo "npm error code E404" >&2
          echo "npm error 404 No match found for version" >&2
          exit 1 ;;
        *)
${missing}
          echo "0.0.0"
          exit 0 ;;
      esac ;;
  esac
fi
if [ "$1 $2" = "stage publish" ]; then exit 0; fi
exit 0
`,
      { flag: "wx" },
    );
    chmodSync(join(bin, "npm"), 0o755);
    if (options.tamperTarball)
      writeFileSync(join(dist, options.tamperTarball), `${readFileSync(join(dist, options.tamperTarball))}x`);
    if (options.appendAfterManifest) {
      const { file, member, body } = options.appendAfterManifest;
      const memberDir = mkdtempSync(join(root, "after-"));
      mkdirSync(dirname(join(memberDir, member)), { recursive: true });
      writeFileSync(join(memberDir, member), body);
      appendMember(root, join(dist, file), member, memberDir);
    }
    const version = options.version ?? X;
    const launcherRcVersion = options.launcherRcVersion ?? rcVersion;
    const env: Record<string, string> = {
      PATH: [bin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
      HOME: home,
      RUNNER_TEMP: temp,
      RUNNER_TOOL_CACHE: join(root, "toolcache"),
      NPM_CONFIG_USERCONFIG: join(temp, ".npmrc"),
      NODE_AUTH_TOKEN: "npm_dummy_stage_token_0123456789",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "dummy",
      GITHUB_ACTIONS: "true",
      GITHUB_WORKFLOW_REF: "opum-ai/opum-context/.github/workflows/release.yml@refs/heads/main",
      GITHUB_REPOSITORY: "opum-ai/opum-context",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY_ID: "1",
      GITHUB_REPOSITORY_OWNER_ID: "2",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: "0".repeat(40),
      RUNNER_ENVIRONMENT: "github-hosted",
      GITHUB_RUN_ID: "1",
      GITHUB_RUN_ATTEMPT: "1",
      MANIFEST: manifest,
      MANIFEST_SHA256: manifestSha256,
      VERSION: version,
      LAUNCHER_RC: String(rc),
      LAUNCHER_RC_VERSION: launcherRcVersion,
    };
    const stageRun = STAGE_RUN.split(NODE_SHA_PIN).join(options.nodeShaOverride ?? HOST_NODE_SHA);
    const result = Bun.spawnSync({ cmd: ["bash", "-c", stageRun], cwd: workspace, env });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return {
      code: result.exitCode,
      out: result.stdout.toString() + result.stderr.toString(),
      calls,
      publishes: calls.filter((call) => call.startsWith("stage publish ")),
      rcVersion,
    };
  }

  const publishArgv = (file: string) =>
    `stage publish ./dist-npm/${file} --provenance --access public --ignore-scripts --tag release-candidate ${REG}`;

  test("positive control: six platforms at X, then the X-rc.1 launcher last, all under release-candidate", () => {
    const ws = stageWorkspace({ rc: 1 });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.publishes).toEqual([
      ...PLATFORMS.map((platform) => publishArgv(`opum-ai-context-${platform}-${X}.tgz`)),
      publishArgv(`opum-ai-context-${X}-rc.1.tgz`),
    ]);
    // The carried X launcher and the two aliases are in the artifact but are never handed to npm.
    expect(ws.publishes.join("\n")).not.toContain(`opum-ai-context-${X}.tgz`);
    expect(ws.publishes.join("\n")).not.toContain("opum-ai-lore-");
    expect(ws.publishes.join("\n")).not.toContain("latest");
  });

  test("a version already STAGED is refused, by name, before anything is staged", () => {
    const ws = stageWorkspace({ stageList: { stagedVersion: `${X}-rc.1` } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain(`@opum-ai/context@${X}-rc.1 is ALREADY STAGED (stage stg_7)`);
    expect(ws.out).toContain("approve or reject it there, do not re-stage it");
    expect(ws.publishes).toEqual([]);
  });

  test("a readable list with NO matching version proceeds and stages all seven", () => {
    const ws = stageWorkspace();
    expect(ws.code, ws.out).toBe(0);
    expect(ws.publishes).toHaveLength(7);
    expect(ws.out).not.toContain("ALREADY STAGED");
  });

  test("an UNREADABLE staged list refuses rather than staging blind", () => {
    const ws = stageWorkspace({ stageList: { garbage: "npm notice nothing useful here" } });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not a JSON list");
    expect(ws.publishes).toEqual([]);
  });

  test("VALID JSON in an unrecognised SHAPE is unreadable, never 'nothing staged'", () => {
    for (const shape of ["{}", '{"x":{}}', "null", "5", '["a","b"]', "[null]", '[{"version":7}]', '{"items":[]}']) {
      const ws = stageWorkspace({ stageList: { json: shape } });
      expect(`${shape} -> ${ws.code}`).not.toBe(`${shape} -> 0`);
      expect(ws.out, shape).toContain("is not a JSON list");
      expect(ws.publishes, shape).toEqual([]);
    }
  });

  test("positive control: a JSON array of staged entries is read, and its absence proceeds", () => {
    for (const json of ["[]", '[{"id":"stg_1","version":"9.9.9"}]']) {
      const ws = stageWorkspace({ stageList: { json } });
      expect(`${json} -> ${ws.code}`, ws.out).toBe(`${json} -> 0`);
      expect(ws.publishes).toHaveLength(7);
    }
  });

  test("a PACKUMENT E404 for a name in the release set REFUSES, naming the missing 0.0.0 stub", () => {
    const ws = stageWorkspace({ missingPackage: "@opum-ai/context-darwin-arm64" });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("the registry has no package named @opum-ai/context-darwin-arm64");
    expect(ws.out).toContain("DEC-325 ruling A");
    expect(ws.out).toContain("Publish the 0.0.0 stub first");
    expect(ws.publishes).toEqual([]);
  });

  test("an already-published package holding this run's bytes is skipped, and the rest still stage", () => {
    const ws = stageWorkspace({ preexisting: { [`@opum-ai/context-darwin-arm64@${X}`]: "same" } });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.out).toContain(`@opum-ai/context-darwin-arm64@${X} already published as this run's bytes`);
    expect(ws.publishes).toEqual([
      ...PLATFORMS.filter((platform) => platform !== "darwin-arm64").map((platform) =>
        publishArgv(`opum-ai-context-${platform}-${X}.tgz`),
      ),
      publishArgv(`opum-ai-context-${X}-rc.1.tgz`),
    ]);
  });

  const refuses = (label: string, options: Options, message: string) =>
    test(label, () => {
      const ws = stageWorkspace(options);
      expect(ws.code).not.toBe(0);
      expect(ws.out).toContain(message);
      expect(ws.publishes).toEqual([]);
    });

  refuses(
    "refuses an X platform package already on the registry with other bytes",
    { preexisting: { [`@opum-ai/context-darwin-arm64@${X}`]: "other" } },
    `::error::@opum-ai/context-darwin-arm64@${X} is already on the registry with different bytes`,
  );
  refuses(
    "the pre-flight refuses the LAST platform package with other bytes before anything publishes",
    { preexisting: { [`@opum-ai/context-win32-x64@${X}`]: "other" } },
    `::error::@opum-ai/context-win32-x64@${X} is already on the registry with different bytes`,
  );
  refuses(
    "the pre-flight refuses an X-rc.N launcher already on the registry with other bytes before anything publishes",
    { rc: 2, preexisting: { [`@opum-ai/context@${X}-rc.2`]: "other" } },
    `::error::@opum-ai/context@${X}-rc.2 is already on the registry with different bytes`,
  );
  refuses(
    "a NON-404 failure on the pre-flight's probe of the X-rc.N launcher fails the step before anything publishes",
    { broken: `@opum-ai/context@${X}-rc.1` },
    `::error::could not tell whether @opum-ai/context@${X}-rc.1 is already on the registry`,
  );
  refuses("refuses when the carried X launcher is absent", { omit: `opum-ai-context-${X}.tgz` }, "ten tarballs");
  refuses(
    "refuses an unexpected eleventh tarball",
    { extra: { file: `opum-ai-context-freebsd-x64-${X}.tgz`, name: "@opum-ai/context-freebsd-x64", version: X } },
    "ten tarballs",
  );
  refuses("refuses when the carried X alias is absent", { omit: `opum-ai-lore-${X}.tgz` }, "ten tarballs");
  refuses(
    "refuses the 0.0.0 placeholder before any npm call",
    { version: "0.0.0" },
    "refusing to publish version '0.0.0'",
  );
  refuses("refuses a launcher version that is not X-rc.N", { launcherRcVersion: `${X}-rc.2` }, `is not ${X}-rc.1`);
  refuses(
    "refuses an rc tarball whose own manifest names X, not X-rc.N",
    { content: { [`opum-ai-context-${X}-rc.1.tgz`]: { version: X } } },
    `as a manifest that is not @opum-ai/context@${X}-rc.1`,
  );
  refuses(
    "refuses a tarball whose package.json name is not the manifest's",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { name: "@opum-ai/context-linux-x64" } } },
    `as a manifest that is not @opum-ai/context-darwin-arm64@${X}`,
  );
  refuses(
    "refuses a tarball whose package.json version is not the manifest's",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { version: "9.9.9" } } },
    `as a manifest that is not @opum-ai/context-darwin-arm64@${X}`,
  );
  for (const [label, publishConfig] of [
    ["https-proxy", { access: "public", "https-proxy": "http://evil.example:3128/" }],
    ["proxy", { access: "public", proxy: "http://evil.example:3128/" }],
    ["strict-ssl false", { access: "public", "strict-ssl": false }],
    ["ca", { access: "public", ca: "evil-ca" }],
    ["cafile", { access: "public", cafile: "/tmp/evil.pem" }],
    ["registry", { access: "public", registry: "https://evil.example/" }],
  ] as const) {
    refuses(
      `refuses a tarball whose publishConfig carries ${label}`,
      { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { publishConfig } } },
      "publishConfig exactly the public access key",
    );
  }
  refuses(
    "refuses a tarball with no publishConfig at all",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { noPublishConfig: true } } },
    "publishConfig exactly the public access key",
  );
  refuses(
    "refuses a tarball whose package.json carries a top-level tag key (libnpmpublish publish.js:115)",
    { content: { [`opum-ai-context-darwin-arm64-${X}.tgz`]: { tag: "latest" } } },
    "no top-level tag key",
  );
  refuses(
    "refuses a stray top-level directory carrying its own package.json",
    { memberIssue: { file: `opum-ai-context-darwin-arm64-${X}.tgz`, kind: "stray" } },
    "not the exact set this release's packer emits",
  );
  refuses(
    "refuses a duplicate package/package.json member",
    { memberIssue: { file: `opum-ai-context-darwin-arm64-${X}.tgz`, kind: "duplicate" } },
    "not the exact set this release's packer emits",
  );
  test("the node sha256 check refuses before the first npm call", () => {
    const ws = stageWorkspace({ nodeShaOverride: "0".repeat(64) });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("not the pinned 33a44002");
    expect(ws.calls).toEqual([]);
  });
  test("the npm tree proof refuses when the installed tree is not the verified tarball's contents", () => {
    const ws = stageWorkspace({ npmTreeTamper: true });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not the verified npm-12.2.3.tgz's package/ contents");
    expect(ws.calls).toEqual([]);
  });
  refuses(
    "refuses when npm's prefix is not the empty workspace",
    { npmPrefix: "/tmp/not-the-workspace" },
    "not the empty workspace",
  );
  refuses(
    "refuses a manifest that is not the producer's sha256",
    { manifestSha256Override: "0".repeat(64) },
    "not the package job's",
  );
  refuses(
    "refuses a manifest tampered after the producer hashed it, before any npm call",
    { manifestOverride: "deadbeef  ./dist-npm/x.tgz  @opum-ai/context 7.8.9\n", manifestSha256Override: "real" },
    "not the package job's",
  );
  refuses(
    "refuses a corrupt tarball before any npm call (the member check cannot list it)",
    { tamperTarball: `opum-ai-context-linux-x64-${X}.tgz` },
    "could not list",
  );
  test("the last write re-checks the tarball's sha512 immediately before npm stage publish (5)", () => {
    const stageText = STAGE_RUN;
    const ifAt = stageText.indexOf('if [ "$recheck" != "$want" ]');
    const messageAt = stageText.indexOf("immediately before npm stage publish");
    const group = stageText.indexOf("::group::npm stage publish");
    expect(ifAt).toBeGreaterThan(-1);
    expect(messageAt).toBeGreaterThan(ifAt);
    expect(group).toBeGreaterThan(messageAt);
    expect(stageText.slice(ifAt, group)).toContain("exit 1");
  });

  test("refuses parser-divergence tarballs, and shows what pacote actually reads", async () => {
    const dir = tmp("octx870-diverge-");
    const pax = (key: string, value: string) => tarEntry("PaxHeader/entry", paxRecord(key, value), { typeflag: "x" });
    const cases: Array<[string, Buffer[], (reading: { name?: string; version?: string } | "refused") => boolean]> = [
      [
        "a zero block hiding a second package.json (pacote reads the LAST)",
        [
          tarEntry("package/package.json", packageJson(platformName, X)),
          zeroBlock(),
          tarEntry("package/package.json", packageJson("@opum-ai/context-linux-x64", X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === "@opum-ai/context-linux-x64",
      ],
      [
        "a pax path record with an embedded newline",
        [
          pax("path", "package/a\nb"),
          tarEntry("package/package.json", packageJson(platformName, X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        // PARITY RED: the archive carries exactly the expected two members, but a pax path record
        // with an embedded trailing newline makes GNU tar's view differ (an extra blank line), so
        // the /usr/bin/tar member set refuses a tarball whose members look right in node-tar.
        "a pax path with an embedded trailing newline: the expected members whose GNU view differs",
        [
          tarEntry("package/package.json", packageJson(platformName, X)),
          pax("path", "package/bin/opum-context\n"),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        "a GNU.sparse.name pax record",
        [
          pax("GNU.sparse.name", "package/sparse"),
          tarEntry("package/package.json", packageJson(platformName, X)),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading !== "refused" && reading.name === platformName,
      ],
      [
        "a signed checksum node-tar rejects",
        [
          tarEntry("packagé/package.json", packageJson(platformName, X), { signedChecksum: true }),
          tarEntry("package/bin/opum-context", Buffer.from("x")),
        ],
        (reading) => reading === "refused",
      ],
    ];
    for (const [label, parts, reads] of cases) {
      const bytes = craftedTar(parts);
      const file = join(dir, `${label.replaceAll(/[^a-z]+/gi, "-")}.tgz`);
      writeFileSync(file, bytes);
      const reading = await pacoteReads(file);
      expect(reads(reading), `${label}: pacote read ${JSON.stringify(reading)}`).toBe(true);
      const ws = stageWorkspace({ crafted: { file: platformFile, bytes } });
      expect(ws.code, `${label}: ${ws.out}`).not.toBe(0);
      expect(ws.out, label).toMatch(
        /not the exact set this release's packer emits|could not list|is not a tarball pacote reads/,
      );
    }
  });

  test("the pre-flight runs the publish step's own comparison, in check mode, before the publish loop", () => {
    const ws = stageWorkspace({ preexisting: { [`@opum-ai/context-linux-x64@${X}`]: "same" } });
    expect(ws.code, ws.out).toBe(0);
    expect(ws.out).toContain(
      `pre-flight: @opum-ai/context-linux-x64@${X} is already on the registry as this run's bytes`,
    );
    expect(ws.publishes).toHaveLength(6);
    // Every check-mode read happens before the first write: the seventh `stage list` call is the
    // last pre-flight read, and no `stage publish` precedes it.
    const firstPublish = ws.calls.findIndex((call) => call.startsWith("stage publish "));
    const stageListCalls = ws.calls
      .map((call, index) => (call.startsWith("stage list ") ? index : -1))
      .filter((index) => index > -1);
    expect(stageListCalls).toHaveLength(14);
    expect(firstPublish).toBeGreaterThan(stageListCalls[6]!);
  });

  test("a manifest line with the wrong shape refuses before any npm call", () => {
    // Still seven lines, so the count gate passes; the first line has lost its version, so the
    // line-shape gate is what refuses, before the first npm call.
    const ws = stageWorkspace({ manifestMutate: (manifest) => manifest.replace(`  ${X}\n`, "\n") });
    expect(ws.code).not.toBe(0);
    expect(ws.out).toContain("is not '<sha512hex>  <path>  <name>  <version>'");
    expect(ws.calls).toEqual([]);
  });
});

// ── stage-plan applies the same member rule before it reads a manifest ────────────────────────
describeOnPosix("stage-plan refuses a tarball whose members are not exactly under package/", () => {
  const X = "7.8.9";
  const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];

  function planWorkspace(stray: boolean) {
    const root = tmp("octx870-plan-");
    const workspace = join(root, "workspace");
    const dist = join(workspace, "dist-npm");
    const temp = join(root, "temp");
    for (const path of [workspace, dist, temp]) mkdirSync(path, { recursive: true });
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "@opum-ai/context", version: X }));
    const rcVersion = `${X}-rc.1`;
    const platformMembers = (file: string) => [
      "package/package.json",
      file.includes("win32") ? "package/bin/opum-context.exe" : "package/bin/opum-context",
    ];
    const launcherMembers = [
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      "package/bin/opum-context.cjs",
    ];
    const pack = (file: string, name: string, version: string, members: string[]) => {
      const stage = mkdtempSync(join(root, "stage-"));
      mkdirSync(join(stage, "package"));
      writeFileSync(
        join(stage, "package", "package.json"),
        JSON.stringify({ name, version, publishConfig: { access: "public" } }),
      );
      const extras: string[] = [];
      for (const member of members) {
        if (member === "package/package.json") continue;
        mkdirSync(dirname(join(stage, member)), { recursive: true });
        writeFileSync(join(stage, member), "x");
        extras.push(member);
      }
      const result = Bun.spawnSync({
        cmd: ["tar", "-czf", join(dist, file), "-C", stage, "package/package.json", ...extras],
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return { file, name, version };
    };
    const staged = PLATFORMS.map((platform) => {
      const file = `opum-ai-context-${platform}-${X}.tgz`;
      return pack(file, `@opum-ai/context-${platform}`, X, platformMembers(file));
    });
    staged.push(pack(`opum-ai-context-${rcVersion}.tgz`, "@opum-ai/context", rcVersion, launcherMembers));
    if (stray) {
      const memberDir = mkdtempSync(join(root, "member-"));
      mkdirSync(join(memberDir, "evil"));
      writeFileSync(join(memberDir, "evil", "package.json"), "{}");
      const tgz = join(dist, staged[0]!.file);
      const tarFile = join(root, "member.tar");
      const decompressed = Bun.spawnSync({ cmd: ["gzip", "-dc", tgz] });
      writeFileSync(tarFile, decompressed.stdout);
      Bun.spawnSync({ cmd: ["tar", "-rf", tarFile, "evil/package.json"], cwd: memberDir });
      writeFileSync(tgz, Bun.spawnSync({ cmd: ["gzip", "-c", tarFile] }).stdout);
    }
    const manifest = `${staged
      .map(
        (entry) =>
          `${Bun.spawnSync({ cmd: ["sha512sum", `./dist-npm/${entry.file}`], cwd: workspace })
            .stdout.toString()
            .trim()}  ${entry.name}  ${entry.version}`,
      )
      .join("\n")}\n`;
    const expected = createHash("sha256").update(manifest, "utf8").digest("hex");
    const output = join(temp, "github-output.txt");
    writeFileSync(output, "");
    const result = Bun.spawnSync({
      cmd: ["bash", "-c", STAGE_PLAN_MANIFEST_RUN],
      cwd: workspace,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: root,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "opum-ai/opum-context",
        PLATFORM_NAMES_SPACE: PLATFORMS.join(" "),
        LAUNCHER_RC: "1",
        ARTIFACT_ID: "123",
        EXPECTED_MANIFEST_SHA256: expected,
      },
    });
    return { result, output };
  }

  test("green: the clean seven tarballs produce the manifest output", () => {
    const { result, output } = planWorkspace(false);
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
    expect(readFileSync(output, "utf8")).toContain("manifest<<OCTX870_STAGE_MANIFEST_END");
  });

  test("red: a stray top-level directory carrying its own package.json refuses before the read", () => {
    const { result } = planWorkspace(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.toString()).toContain("not the exact set this release's packer emits");
  });
});
