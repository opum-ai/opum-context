/**
 * OCTX-913 (DEC-317 (a23)): the release gate probe's first-publish handling.
 *
 * RULING: on the first @opum-ai/context publish there is no previous release to be the negative
 * control. The probe treats a run as a first publish ONLY when BOTH hold: npm view
 * @opum-ai/context reports E404 (read from npm's error CODE, not from prose), AND the repository
 * has no release tag matching opum-context's own tag pattern. Then it runs the fresh present arm
 * only, skipping the previous-release install and the absent arm, and writes a ::warning:: and a
 * job-summary line naming the first publish with no previous-release control. Every other npm
 * failure, or an E404 while a release tag exists, fails closed.
 *
 * Two layers are proven here:
 *   1. the resolver (scripts/release-gate-probe.mjs resolve-previous): the two-signal truth table,
 *      npm's structured error-code parsing, and the release-tag pattern; and
 *   2. the release.yml probe step itself, executed as bash with stub npm/git and the REAL probe
 *      script against fake binaries, so the warning, summary line and fresh-arm-only calls are
 *      the workflow's own text.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as yaml from "js-yaml";
import {
  classifyRegistryView,
  decidePreviousRelease,
  main,
  RELEASE_TAG_PATTERN,
  releaseTagsIn,
} from "../scripts/release-gate-probe.mjs";

const ROOT = join(import.meta.dir, "..");
const RELEASE_YML = join(ROOT, ".github", "workflows", "release.yml");
const PROBE_SCRIPT = join(ROOT, "scripts", "release-gate-probe.mjs");
const IS_MAIN_SCRIPT = join(ROOT, "scripts", "is-main.mjs");
const PROBE_STEP_NAME = "Probe the qualified fresh binary and the previous release binary";

function probeStepText(): string {
  const doc = yaml.load(readFileSync(RELEASE_YML, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
  };
  const matches = (doc.jobs["release-gate-probe"]?.steps ?? []).filter((s) => s.name === PROBE_STEP_NAME);
  expect(matches).toHaveLength(1);
  return (matches[0]?.run ?? "").replace(/\$\{\{\s*github\.run_id\s*\}\}/g, "4242");
}

const E404_JSON = '{\n  "error": {\n    "code": "E404",\n    "summary": "Not Found"\n  }\n}\n';

describe("OCTX-913: npm view classification reads npm's error CODE, not prose", () => {
  test("an exact version in npm's JSON string is the previous release", () => {
    expect(classifyRegistryView({ status: 0, stdout: '"0.14.1"\n', stderr: "" })).toEqual({
      kind: "version",
      version: "0.14.1",
    });
  });

  test.each([
    ["exit 0 with an empty answer", { status: 0, stdout: "", stderr: "" }, /printed nothing/],
    [
      "exit 0 with plain text instead of JSON",
      { status: 0, stdout: "0.14.1", stderr: "" },
      /not a JSON version string/,
    ],
    ["exit 0 with a non-string JSON value", { status: 0, stdout: '["0.14.1"]', stderr: "" }, /not an exact X\.Y\.Z/],
    ["exit 0 with a range", { status: 0, stdout: '"^0.14.1"', stderr: "" }, /not an exact X\.Y\.Z/],
    ["exit 0 with a flag", { status: 0, stdout: '"0.14.1 --foreground-scripts"', stderr: "" }, /not an exact X\.Y\.Z/],
    ["exit 0 with a shell fragment", { status: 0, stdout: '"0.14.1;touch pwned"', stderr: "" }, /not an exact X\.Y\.Z/],
    ["exit 0 with a prerelease", { status: 0, stdout: '"0.14.1-rc.1"', stderr: "" }, /not an exact X\.Y\.Z/],
    [
      "exit 0 with a newline inside the string",
      { status: 0, stdout: '"0.14.1\\n;pwned"', stderr: "" },
      /not an exact X\.Y\.Z/,
    ],
    [
      "exit 0 with a trailing newline inside the string",
      { status: 0, stdout: '"0.14.1\\n"', stderr: "" },
      /not an exact X\.Y\.Z/,
    ],
  ])("%s FAILS closed", (_name, input, message) => {
    const result = classifyRegistryView(input);
    expect(result.kind).toBe("failed");
    if (result.kind === "failed") expect(result.message).toMatch(message);
  });

  test("a non-zero exit carrying npm's structured E404 code is the absent signal", () => {
    const result = classifyRegistryView({ status: 1, stdout: E404_JSON, stderr: "npm error code E404\n" });
    expect(result).toEqual({ kind: "e404" });
  });

  test.each([
    ["a different npm error code", '{"error":{"code":"E403","summary":"Forbidden"}}', 1],
    ["a non-E404 code whose summary merely says 404", '{"error":{"code":"E500","summary":"E404 is mentioned"}}', 1],
    ["a lower-case code", '{"error":{"code":"e404"}}', 1],
    ["a state with no error code", '{"error":{"summary":"NotFound"}}', 1],
    ["a non-object JSON answer", '"E404"', 1],
    ["an array around the error object", '[{"error":{"code":"E404"}}]', 1],
    ["an empty failure answer", "", 1],
    ["a non-zero exit with no JSON at all", "npm error code E404\n", 2],
  ])("%s FAILS closed (never a first-publish signal)", (_name, stdout, status) => {
    expect(classifyRegistryView({ status, stdout, stderr: "npm error code E404\n" }).kind).toBe("failed");
  });

  test("a prose-only E404 on stderr is NOT npm's error code and FAILS closed", () => {
    const result = classifyRegistryView({
      status: 1,
      stdout: "",
      stderr: "npm error code E404\nnpm error 404 No match found for version\n",
    });
    expect(result.kind).toBe("failed");
  });

  test("a null exit status (process killed) FAILS closed", () => {
    expect(classifyRegistryView({ status: null, stdout: "", stderr: "" }).kind).toBe("failed");
  });
});

describe("OCTX-913: release tags match opum-context's own tag pattern only", () => {
  test("the exported pattern is v<X.Y.Z> and nothing wider", () => {
    const matcher = new RegExp(RELEASE_TAG_PATTERN);
    for (const good of ["v0.9.3", "v1.0.0", "v10.20.30"]) expect(matcher.test(good), good).toBe(true);
    for (const bad of ["1.0.0", "v1.0", "v1.0.0-rc.1", "v1.0.0.0", "release-v1.0.0", "v1.0.0x", "nightly"]) {
      expect(matcher.test(bad), bad).toBe(false);
    }
  });

  test("ls-remote lines are filtered to release tags, peeled entries deduplicated, non-tags ignored", () => {
    const refs = [
      "1111111111111111111111111111111111111111\trefs/tags/v0.9.3",
      "2222222222222222222222222222222222222222\trefs/tags/v0.9.3^{}",
      "3333333333333333333333333333333333333333\trefs/tags/v1.0.0-rc.1",
      "4444444444444444444444444444444444444444\trefs/tags/nightly",
      "5555555555555555555555555555555555555555\trefs/heads/v1.0.0",
      "6666666666666666666666666666666666666666\trefs/tags/v1.0",
      "",
    ].join("\n");
    expect(releaseTagsIn(refs)).toEqual(["v0.9.3"]);
    expect(releaseTagsIn(refs, "^nightly$")).toEqual(["nightly"]);
  });
});

describe("OCTX-913: the two-signal first-publish guard (DEC-317 (a23))", () => {
  const e404 = {
    npmStatus: 1,
    npmStdout: E404_JSON,
    npmStderr: "npm error code E404\n",
  };

  test("E404 AND no release tag is the only first-publish combination", () => {
    expect(decidePreviousRelease({ ...e404, tagsStatus: 0, tagsStdout: "" })).toEqual({ kind: "first-publish" });
    expect(decidePreviousRelease({ ...e404, tagsStatus: 0, tagsStdout: "a\trefs/tags/v1.0.0\n" }).kind).toBe("failed");
    expect(decidePreviousRelease({ ...e404, tagsStatus: 0, tagsStdout: "a\trefs/tags/v1.0.0-rc.1\n" })).toEqual({
      kind: "first-publish",
    });
  });

  test("E404 with a release tag present FAILS CLOSED and names the tag", () => {
    const decision = decidePreviousRelease({ ...e404, tagsStatus: 0, tagsStdout: "abc\trefs/tags/v1.0.0\n" });
    expect(decision.kind).toBe("failed");
    if (decision.kind === "failed") {
      expect(decision.message).toContain("v1.0.0");
      expect(decision.message).toContain("not a first publish");
    }
  });

  test("a non-E404 npm failure FAILS CLOSED even with no release tag", () => {
    const decision = decidePreviousRelease({
      npmStatus: 1,
      npmStdout: '{"error":{"code":"E403"}}',
      npmStderr: "npm error code E403\n",
      tagsStatus: 0,
      tagsStdout: "",
    });
    expect(decision.kind).toBe("failed");
    if (decision.kind === "failed") expect(decision.message).toContain("E403");
  });

  test("E404 with an unreadable tag list FAILS CLOSED (no second signal, no first publish)", () => {
    const decision = decidePreviousRelease({
      ...e404,
      tagsStatus: 128,
      tagsStderr: "fatal: could not read from remote repository\n",
    });
    expect(decision.kind).toBe("failed");
    if (decision.kind === "failed") expect(decision.message).toMatch(/release tags could not be read/);
  });

  test("a resolved version still takes the existing two-arm path, even if the tag read failed", () => {
    const decision = decidePreviousRelease({
      npmStatus: 0,
      npmStdout: '"0.14.1"',
      npmStderr: "",
      tagsStatus: 128,
      tagsStderr: "fatal\n",
    });
    expect(decision).toEqual({ kind: "previous", version: "0.14.1" });
  });
});

describe("OCTX-913: the resolve-previous subcommand", () => {
  function runResolve(
    files: { npmOut: string; npmErr: string; tagsOut: string; tagsErr: string },
    npmRc: number,
    tagsRc: number,
    pattern: string = RELEASE_TAG_PATTERN,
  ): { code: number; out: string[]; err: string[] } {
    const dir = mkdtempSync(join(tmpdir(), "octx913-cli-"));
    try {
      const paths = {
        npmOut: join(dir, "npm.out"),
        npmErr: join(dir, "npm.err"),
        tagsOut: join(dir, "tags.out"),
        tagsErr: join(dir, "tags.err"),
      };
      writeFileSync(paths.npmOut, files.npmOut);
      writeFileSync(paths.npmErr, files.npmErr);
      writeFileSync(paths.tagsOut, files.tagsOut);
      writeFileSync(paths.tagsErr, files.tagsErr);
      const out: string[] = [];
      const err: string[] = [];
      const code = main(
        [
          "resolve-previous",
          "--npm-rc",
          String(npmRc),
          "--npm-stdout",
          paths.npmOut,
          "--npm-stderr",
          paths.npmErr,
          "--tags-rc",
          String(tagsRc),
          "--tags-stdout",
          paths.tagsOut,
          "--tags-stderr",
          paths.tagsErr,
          "--tag-pattern",
          pattern,
        ],
        { out: (line) => out.push(line), err: (line) => err.push(line) },
      );
      return { code, out, err };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("prints `previous <version>` and exits 0 on a published release", () => {
    const r = runResolve({ npmOut: '"0.14.1"\n', npmErr: "", tagsOut: "", tagsErr: "" }, 0, 0);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["previous 0.14.1"]);
    expect(r.err).toEqual([]);
  });

  test("prints `first-publish` and exits 0 only for E404 + no release tag", () => {
    const r = runResolve({ npmOut: E404_JSON, npmErr: "npm error code E404\n", tagsOut: "", tagsErr: "" }, 1, 0);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["first-publish"]);
    expect(r.err).toEqual([]);
  });

  test("fails closed with exit 1 and a single ::error:: line; newlines are escaped, never raw", () => {
    const r = runResolve(
      { npmOut: "bad\nline%0A", npmErr: "npm error code E999\nsecond line", tagsOut: "", tagsErr: "" },
      0,
      0,
    );
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err).toHaveLength(1);
    expect(r.err[0]?.startsWith("::error::")).toBe(true);
    expect(r.err[0]).not.toContain("\n");
    expect(r.err[0]).toContain("%25");
  });

  test("usage errors exit 2", () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    expect(main(["resolve-previous"], io)).toBe(2);
    expect(main(["resolve-previous", "--wat"], io)).toBe(2);
    expect(
      main(
        [
          "resolve-previous",
          "--npm-rc",
          "x",
          "--npm-stdout",
          "a",
          "--npm-stderr",
          "b",
          "--tags-rc",
          "0",
          "--tags-stdout",
          "c",
          "--tags-stderr",
          "d",
          "--tag-pattern",
          "^v",
        ],
        io,
      ),
    ).toBe(2);
    expect(
      main(
        [
          "resolve-previous",
          "--npm-rc",
          "0",
          "--npm-stdout",
          "a",
          "--npm-stderr",
          "b",
          "--tags-rc",
          "0",
          "--tags-stdout",
          "c",
          "--tags-stderr",
          "d",
          "--tag-pattern",
          "[",
        ],
        io,
      ),
    ).toBe(2);
  });
});

test("OCTX-913: the workflow carries the same tag pattern, asks npm for JSON and reads tags by pattern", () => {
  const run = probeStepText();
  const patterns = [...run.matchAll(/^release_tag_pattern='([^']*)'$/gm)].map((m) => m[1]);
  expect(patterns).toEqual([RELEASE_TAG_PATTERN]);
  expect(run).toContain("npm view @opum-ai/context version --json");
  expect(run).toContain("git ls-remote --tags --refs origin");
  expect(run).not.toMatch(/git tag --list\s*\|\s*wc/);
  expect(run).toContain("resolve-previous");
  expect(run).toContain("::warning::release gate probe: FIRST PUBLISH");
  expect(run).toContain("GITHUB_STEP_SUMMARY");
});

const describePosix = process.platform === "win32" ? describe.skip : describe;

interface Scenario {
  npm: { rc: number; stdout: string; stderr: string };
  tags: { rc: number; stdout: string; stderr: string };
}

interface StepResult {
  status: number | null;
  out: string;
  summary: string;
  npmLog: string;
  gitLog: string;
  freshLog: string;
  previousLog: string;
}

/** Runs release.yml's probe step body against a fake qualified tarball, stub npm/git and the real probe. */
function runProbeStep(scenario: Scenario): StepResult {
  const root = mkdtempSync(join(tmpdir(), "octx913-step-"));
  try {
    const platform = "linux-x64";
    const binary = "opum-context";
    const version = "1.0.0";
    const runId = "4242";
    const bin = join(root, "bin");
    const scripts = join(root, "scripts");
    const temp = join(root, "temp");
    mkdirSync(bin, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    mkdirSync(temp, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@opum-ai/context", version }));
    writeFileSync(join(scripts, "release-gate-probe.mjs"), readFileSync(PROBE_SCRIPT));
    writeFileSync(join(scripts, "is-main.mjs"), readFileSync(IS_MAIN_SCRIPT));

    const npmLog = join(root, "npm.log");
    const gitLog = join(root, "git.log");
    const freshLog = join(root, "fresh.log");
    const previousLog = join(root, "previous.log");
    for (const file of [npmLog, gitLog, freshLog, previousLog]) writeFileSync(file, "");

    const freshBinary = join(root, "fresh-binary.sh");
    writeFileSync(
      freshBinary,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FRESH_BINARY_LOG"
if [ "$1" = "agents" ] && [ "$2" = "--target" ]; then
  mkdir -p .agents/skills/lore
  printf 'x\\n' > .agents/skills/lore/SKILL.md
  exit 0
fi
if [ "$1" = "agents" ] && [ "$2" = "--check" ]; then exit 0; fi
exit 1
`,
    );
    chmodSync(freshBinary, 0o755);
    const previousBinary = join(root, "previous-binary.sh");
    writeFileSync(
      previousBinary,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$PREVIOUS_BINARY_LOG"
if [ "$1" = "agents" ] && [ "$2" = "--check" ]; then
  printf 'out-of-date .codex/skills/lore/SKILL.md\\n'
  exit 6
fi
exit 1
`,
    );
    chmodSync(previousBinary, 0o755);

    const artifactDir = join(root, "qualified-packages", `ladybug-package-qualification-${platform}-${runId}`);
    mkdirSync(artifactDir, { recursive: true });
    const stage = join(root, "stage", "package", "bin");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, binary), readFileSync(freshBinary));
    chmodSync(join(stage, binary), 0o755);
    const tarball = join(artifactDir, `opum-ai-context-${platform}-${version}.tgz`);
    const tar = spawnSync("tar", ["-czf", tarball, `package/bin/${binary}`], {
      cwd: join(root, "stage"),
      encoding: "utf8",
    });
    if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);

    const npmStub = join(bin, "npm");
    writeFileSync(
      npmStub,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
if [ "$1" = "view" ]; then
  printf '%s' "$NPM_VIEW_STDOUT"
  printf '%s' "$NPM_VIEW_STDERR" >&2
  exit "$NPM_VIEW_RC"
fi
if [ "$1" = "install" ]; then
  prefix=""
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --prefix) prefix="$2"; shift 2 ;;
      --*) shift ;;
      *) shift ;;
    esac
  done
  mkdir -p "$prefix/node_modules/@opum-ai/context-$PLATFORM_NAME/bin"
  cp "$STUB_PREVIOUS_BINARY" "$prefix/node_modules/@opum-ai/context-$PLATFORM_NAME/bin/$BINARY_NAME"
  chmod +x "$prefix/node_modules/@opum-ai/context-$PLATFORM_NAME/bin/$BINARY_NAME"
  exit 0
fi
exit 0
`,
    );
    chmodSync(npmStub, 0o755);
    const gitStub = join(bin, "git");
    writeFileSync(
      gitStub,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GIT_LOG"
printf '%s' "$GIT_TAGS_STDOUT"
printf '%s' "$GIT_TAGS_STDERR" >&2
exit "$GIT_TAGS_RC"
`,
    );
    chmodSync(gitStub, 0o755);

    const summaryPath = join(root, "summary.md");
    writeFileSync(summaryPath, "");
    const stepPath = join(root, "probe-step.sh");
    writeFileSync(stepPath, probeStepText());

    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", stepPath], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: summaryPath,
        PLATFORM_NAME: platform,
        BINARY_NAME: binary,
        NPM_LOG: npmLog,
        GIT_LOG: gitLog,
        FRESH_BINARY_LOG: freshLog,
        PREVIOUS_BINARY_LOG: previousLog,
        NPM_VIEW_STDOUT: scenario.npm.stdout,
        NPM_VIEW_STDERR: scenario.npm.stderr,
        NPM_VIEW_RC: String(scenario.npm.rc),
        GIT_TAGS_STDOUT: scenario.tags.stdout,
        GIT_TAGS_STDERR: scenario.tags.stderr,
        GIT_TAGS_RC: String(scenario.tags.rc),
        STUB_PREVIOUS_BINARY: previousBinary,
      },
    });
    return {
      status: result.status,
      out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      summary: readFileSync(summaryPath, "utf8"),
      npmLog: readFileSync(npmLog, "utf8"),
      gitLog: readFileSync(gitLog, "utf8"),
      freshLog: readFileSync(freshLog, "utf8"),
      previousLog: readFileSync(previousLog, "utf8"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const E404_SCENARIO = { rc: 1, stdout: E404_JSON, stderr: "npm error code E404\n" };

describePosix("OCTX-913: release.yml's release-gate-probe step, executed with stub npm and git", () => {
  test("first publish (E404 + no release tag): fresh present arm only, ::warning:: and summary line", () => {
    const r = runProbeStep({ npm: E404_SCENARIO, tags: { rc: 0, stdout: "", stderr: "" } });
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning::release gate probe: FIRST PUBLISH of @opum-ai/context");
    expect(r.out).toContain("no previous release to be the control");
    expect(r.out).toContain("DEC-317 (a23)");
    expect(r.summary).toMatch(/^- release gate probe: FIRST PUBLISH of @opum-ai\/context/m);
    expect(r.summary).toContain("no previous-release control");
    expect(r.summary).toContain("DEC-317 (a23)");
    expect(r.npmLog).toContain("view @opum-ai/context version --json");
    expect(r.npmLog).not.toContain("install");
    expect(r.freshLog).toContain("agents --target codex");
    expect(r.freshLog).toContain("agents --check --target codex");
    expect(r.previousLog).toBe("");
    expect(r.gitLog).toContain("ls-remote --tags --refs origin");
  });

  test("E404 while a release tag exists FAILS CLOSED and runs no arm", () => {
    const r = runProbeStep({
      npm: E404_SCENARIO,
      tags: { rc: 0, stdout: "abc123\trefs/tags/v1.0.0\n", stderr: "" },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("::error::release gate probe:");
    expect(r.out).toContain("v1.0.0");
    expect(r.out).toContain("not a first publish");
    expect(r.summary).toBe("");
    expect(r.npmLog).not.toContain("install");
    expect(r.freshLog).toBe("");
    expect(r.previousLog).toBe("");
  });

  test("a non-E404 npm failure FAILS CLOSED and runs no arm", () => {
    const r = runProbeStep({
      npm: { rc: 1, stdout: '{"error":{"code":"E403"}}', stderr: "npm error code E403\n" },
      tags: { rc: 0, stdout: "", stderr: "" },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("E403");
    expect(r.out).toContain("could not read the previous release");
    expect(r.summary).toBe("");
    expect(r.npmLog).not.toContain("install");
    expect(r.freshLog).toBe("");
    expect(r.previousLog).toBe("");
  });

  test("an E404 with an UNREADABLE tag list FAILS CLOSED and runs no arm", () => {
    const r = runProbeStep({
      npm: E404_SCENARIO,
      tags: { rc: 128, stdout: "", stderr: "fatal: could not read from remote repository\n" },
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("release tags could not be read");
    expect(r.freshLog).toBe("");
    expect(r.previousLog).toBe("");
  });

  test("E404 with only a prerelease tag (not a release tag) is still a first publish", () => {
    const r = runProbeStep({
      npm: E404_SCENARIO,
      tags: { rc: 0, stdout: "abc\trefs/tags/v1.0.0-rc.1\n", stderr: "" },
    });
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning::release gate probe: FIRST PUBLISH");
    expect(r.freshLog).not.toBe("");
    expect(r.previousLog).toBe("");
  });

  test("a published release still installs the previous version and runs both arms", () => {
    const r = runProbeStep({
      npm: { rc: 0, stdout: '"0.14.1"\n', stderr: "" },
      tags: { rc: 0, stdout: "", stderr: "" },
    });
    expect(r.status).toBe(0);
    expect(r.npmLog).toContain("install --ignore-scripts");
    expect(r.npmLog).toContain("@opum-ai/context-linux-x64@0.14.1");
    expect(r.freshLog).toContain("agents --target codex");
    expect(r.freshLog).toContain("agents --check --target codex");
    expect(r.previousLog).toContain("agents --check --target codex");
    expect(r.summary).toBe("");
    expect(r.out).not.toContain("FIRST PUBLISH");
  });
});
