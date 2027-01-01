#!/usr/bin/env node
// scripts/release-gate-probe.mjs — prove that the release's own platform binary can do
// something the previous published release cannot (LCLI-738, DEC-204 (b), OPAG-1419).
//
// WHY A GATE NEEDS THIS. Every other release check reads the tree or the qualified tarball;
// none of them answers "is the artifact this release stages actually NEW code, and can the
// gate tell?" A release whose host binary is silently the previous release's bytes, or whose
// feature never made it into the compiled binary, passed every existing job. This probe runs
// the SAME command against two binaries and requires OPPOSITE outcomes:
//
//   FRESH    — the binary unpacked from this run's matching-host-qualified platform tarball,
//              run with --expect present.
//   PREVIOUS — the platform package at npm's `latest` (deliberately NOT the release-candidate
//              dist-tag), run with --expect absent.
//
// THE PROBE FEATURE is new since 1.0.2: `query --across-refs` reports a ref whose documents are
// kept in a stored form (Git LFS pointer text) as unread. The probe builds a Git repository in a
// scratch directory with two branches: `healthy` holds one page, and `stored` holds in addition a
// page that is only the three lines of an LFS pointer, committed as plain text. No attributes file,
// no filter setting and no Git LFS are involved. It runs `query` for a word of the healthy page
// with `--across-refs=<branch>`. The `healthy` branch is the control for the control: BOTH binaries
// must exit 0, print the hit and report complete coverage there. On `stored` the fresh binary is
// asked with `--json`: it exits 6, prints nothing on stdout, and its stderr error envelope names
// `docs/stored.md` and `Git LFS` in `coverage.refsUnreadable`; 1.0.2 exits 0, prints the hit and
// reports the coverage as complete. The expected 1.0.2 line was measured with the published 1.0.2
// program on darwin-arm64 on 2026-12-30.
//
// THE NEGATIVE CONTROL ASSERTS A SIGNATURE, NOT MERELY AN EXIT STATUS. The previous release must
// exit 0, print the hit and print the EXACT coverage line, all on the `stored` branch. An unrelated
// breakage (a bad install, a crash on startup) therefore fails the gate rather than masquerading as
// the control, and so does a process killed by a signal, which has no exit status to read.
//
// THE PROBE IS DELIBERATELY SELF-OBSOLESCING. Once the previous release has the probed feature,
// the control can no longer answer as asserted: the gate goes red and the release
// author must move the probe to a feature new in THAT release. The failure message says so.
//
// FIRST PUBLISH (DEC-317 (a23), DEC-317 (a36)(2) / OCTX-933). On the first @opum-ai/context
// publish there is no previous release to be the negative control. `resolve-previous` decides,
// from npm's answer and the repository's release tags, whether this run is that case. It is the
// first publish only when NO release tag in the repository matches opum-context's own tag pattern
// (`v<X.Y.Z>`, the tag scripts/github-release.mjs cuts as `v${version}` and scripts/pair-receipt.mjs
// resolves as exactly refs/tags/v<version>; the workflow passes its own `release_tag_pattern`) AND
// npm's answer is either
//   - the structured E404 error code for `npm view @opum-ai/context version deprecated --json`
//     (read from npm's error object, never from prose), or
//   - the DEC-325 (a1) reservation stub: version 0.0.0 WITH the exact launcher reservation
//     deprecation message (`not released yet; install @opum-ai/lore`). A 0.0.0 without that
//     message, or with any other message, is NOT a reservation and takes the previous-release path.
// Only then does the job run the fresh present arm alone, with a visible warning and job-summary
// line naming the first publish with no previous-release control. Every other npm failure, an E404
// or a reservation while a release tag exists, or a tag read that fails, refuses rather than
// dropping the control. Release 2 must carry the control again, on a feature new in release 2.
//
// NPM SHAPES. Measured 2026-12-19: npm 10.9.8 prints `npm view <pkg> version deprecated --json`
// as a JSON string when only the version resolves (`"0.15.1"`) and as an object when deprecated
// also resolves (`{"version":"0.0.0","deprecated":"..."}`); npm 12.2.1 prints a ONE-ELEMENT ARRAY
// of either. Measured on npm 12.2.1 as well (#111 N2): a nonexistent package's E404 FAILURE is the
// plain error object `{"error":{"code":"E404",...}}` with exit 1 — NOT wrapped in that one-element
// array. The parser accepts both shapes and fails closed on zero or several answers.
//
// NO SHELL, NO PLUGIN DETECTION. Binaries are spawned as argv arrays with no shell string, so a
// path with spaces is one argument. `OPUM_CONTEXT_AGENT_PLUGINS=off` (and the legacy
// `LORE_AGENT_PLUGINS=off`, for pre-rebrand binaries) is set so that no run of this probe starts a
// runtime's `plugin list`. Git runs the same way, with no user or system settings and no hooks,
// both for building the scratch repository and inside the probed binaries. The scratch directory
// is created under the OS temp dir and removed afterwards; nothing is written to the checkout.
//
// EXIT CODES
//   0  the expectation held
//   1  it did not: the fresh binary did not report the stored branch as unread, the previous binary
//      did not answer it with the hit and the exact coverage line, or either binary did not answer
//      the healthy branch
//   2  usage error, a binary or a Git command could not be run, or a process ended without an exit
//      status (killed by a signal): nothing was measured, which is never a pass

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isMain } from "./is-main.mjs";

/** The feature the probe measures, named in the operator-facing messages. */
const PROBED_FEATURE = "documents in a stored form are reported as unread";

/** The word of the healthy page that `query` searches for. */
export const PROBE_WORD = "zzreleaseprobeword";

/** A hit line for the healthy page starts with this (the score that follows may change). */
const HIT = "healthy  [Reference]";

/** The page and filter the `stored` branch's refusal must name in its `--json` envelope. */
const STORED_DOC_PATH = "docs/stored.md";
const STORED_FILTER = "Git LFS";

/** The two branches of the scratch repository. `healthy` is the control. */
const REFS = ["healthy", "stored"];

/** A document in Git LFS's stored form: the pointer text that stands in for the content. */
const STORED_PAGE = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0123456789abcdef".repeat(4)}\nsize 12345\n`;

/**
 * The EXACT line 1.0.2 prints on stdout for the `stored` branch (measured with the published 1.0.2
 * program on darwin-arm64 on 2026-12-30), and both releases print for the `healthy` branch.
 * Matched as a WHOLE LINE (output split on LF or CRLF, each line trimmed), never as a substring and
 * never as a regular expression built from a variable: a pattern can silently widen, and this
 * string cannot. If the previous release starts saying something else, the absence arm goes red for
 * the operator to look at, which is the self-obsolescence this gate is meant to surface.
 */
export const ABSENT_SIGNATURE = "coverage: complete — 1 ref read";

/** Printed whenever a failed `absent` arm needs the release author to move the probe forward. */
export const STALE_CONTROL_GUIDANCE =
  "The release probe is SELF-OBSOLESCING: the previous release is expected to LACK the feature this release added. If it has it, the probe has aged out and no longer distinguishes a fresh build from the previous one. Update scripts/release-gate-probe.mjs and the release-gate-probe job to probe a feature that is NEW in this release, then re-run.";

/**
 * opum-context's release tag pattern (DEC-317 (a23)): a release tag is exactly `v<X.Y.Z>`, the tag
 * scripts/github-release.mjs cuts as `v${version}` and scripts/pair-receipt.mjs resolves as
 * exactly refs/tags/v<version>. Prerelease `-rc.N` tags and every other tag do not match, so they
 * do not make a repository look like it carries a release. The release-gate-probe job passes its
 * own `release_tag_pattern` literal (held equal to this by test/octx913-first-publish-probe.test.ts).
 */
export const RELEASE_TAG_PATTERN = "^v[0-9]+\\.[0-9]+\\.[0-9]+$";

/** The DEC-325 (a1) reservation stub's version (OCTX-933). */
export const RESERVATION_VERSION = "0.0.0";

/**
 * The exact deprecation notice the DEC-325 (a1) reservation sitting puts on @opum-ai/context
 * (OCTX-933). scripts/pack-first-publication-stubs.mjs exports the same text as LAUNCHER_NOTICE
 * and test/octx913-first-publish-probe.test.ts pins the two equal. Matched as the WHOLE string: a
 * 0.0.0 carrying any other notice, or no notice, is NOT the reservation and takes the
 * previous-release path.
 */
export const RESERVATION_DEPRECATION = "not released yet; install @opum-ai/lore";

/** A version npm may hand to an install argument: exact X.Y.Z, and no line break anywhere. */
const EXACT_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

function isExactVersion(value) {
  return typeof value === "string" && EXACT_VERSION.test(value) && !/[\r\n]/.test(value);
}

/** Workflow-command escaping: `%` -> `%25`, CR -> `%0D`, LF -> `%0A` (`%` first). */
function workflowCommandData(text) {
  return String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** A short, single-line, quoted rendering of an untrusted value for an error message. */
function show(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const flat = String(text ?? "").replace(/[\r\n\t]/g, " ");
  return JSON.stringify(flat.length > 120 ? `${flat.slice(0, 117)}...` : flat);
}

/**
 * One parsed npm answer (after unwrapping npm 12's one-element array): a bare `"X.Y.Z"` from npm
 * 10, or an object `{ version, deprecated? }`. Returns `{ ok: true, version, deprecated }` or
 * `{ ok: false }` when the answer is not an exact version.
 */
function parseRegistryAnswer(value) {
  if (typeof value === "string") {
    return isExactVersion(value) ? { ok: true, version: value, deprecated: undefined } : { ok: false };
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (!isExactVersion(value.version)) return { ok: false };
    return { ok: true, version: value.version, deprecated: value.deprecated };
  }
  return { ok: false };
}

/**
 * Classify one `npm view @opum-ai/context version deprecated --json` run (DEC-317 (a23),
 * DEC-317 (a36)(2)).
 *
 * `--json` success output shapes measured 2026-12-19: npm 10.9.8 prints `"1.2.3"` when only the
 * version resolves and `{"version":"0.0.0","deprecated":"..."}` when deprecated also resolves;
 * npm 12.2.1 prints a one-element array of either. On failure npm puts its structured error object
 * on stdout (`{ "error": { "code": "E404", ... } }`, exit 1); measured on npm 12.2.1 that object
 * is plain, not wrapped in the one-element array its success shapes use (#111 N2). The E404 is
 * read from npm's error CODE in that object, never from prose in stderr: a message merely
 * mentioning 404 or E404 is not evidence the package is absent. Anything else -- another code, an
 * empty or malformed answer, a non-zero exit without a readable error object -- is `failed`.
 *
 * A successful answer is `reservation` ONLY when it is version 0.0.0 AND carries the exact
 * DEC-325 (a1) launcher reservation deprecation message. Any other 0.0.0 (no deprecation, or a
 * different message) is a `version`, so it takes the previous-release path, never the
 * first-publication arm.
 *
 * @returns {{ kind: "version", version: string } | { kind: "reservation" } | { kind: "e404" } | { kind: "failed", message: string }}
 */
export function classifyRegistryView({ status, stdout = "", stderr = "" }) {
  const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
  const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
  if (status === 0) {
    if (out.trim() === "") {
      return {
        kind: "failed",
        message:
          "npm view @opum-ai/context version deprecated --json printed nothing, so the previous release could not be identified",
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch {
      return {
        kind: "failed",
        message: `npm view @opum-ai/context version deprecated --json printed ${show(out)}, which is not a JSON version string, so the previous release could not be identified`,
      };
    }
    // npm 12 wraps the answer in a one-element array; npm 10 prints the value itself. Normalise.
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    if (entries.length !== 1) {
      return {
        kind: "failed",
        message: `npm view @opum-ai/context version deprecated --json printed ${show(parsed)}, which is ${entries.length} answers rather than exactly one version, so the previous release could not be identified`,
      };
    }
    const answer = parseRegistryAnswer(entries[0]);
    if (!answer.ok) {
      return {
        kind: "failed",
        message: `npm view @opum-ai/context version deprecated --json printed ${show(parsed)}, which is not an exact X.Y.Z version, so it is not installed`,
      };
    }
    if (answer.version === RESERVATION_VERSION && answer.deprecated === RESERVATION_DEPRECATION) {
      return { kind: "reservation" };
    }
    return { kind: "version", version: answer.version };
  }
  let doc;
  try {
    doc = JSON.parse(out);
  } catch {
    doc = undefined;
  }
  const code =
    doc !== null &&
    typeof doc === "object" &&
    !Array.isArray(doc) &&
    doc.error !== null &&
    typeof doc.error === "object" &&
    !Array.isArray(doc.error)
      ? doc.error.code
      : undefined;
  if (code === "E404") return { kind: "e404" };
  const firstErrorLine = err.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  return {
    kind: "failed",
    message: `could not read the previous release: npm view @opum-ai/context version deprecated --json exited ${status}${code === undefined ? " without a readable npm error code" : ` with npm error code ${show(code)}`}; the negative control needs the published platform package at npm's latest dist-tag.${firstErrorLine === "" ? "" : ` npm said: ${show(firstErrorLine)}`}`,
  };
}

/**
 * Release tags among `git ls-remote --tags` output whose name matches `pattern` (DEC-317 (a23)).
 * Lines are `<sha>\trefs/tags/<name>` (and `<sha>\trefs/tags/<name>^{}` for annotated tags when
 * `--refs` was not passed). Only names matching the full anchored pattern count: a rc tag, a
 * branch, or any other tag is not a release tag. Sorted and deduplicated.
 */
export function releaseTagsIn(refsText, pattern = RELEASE_TAG_PATTERN) {
  const matcher = new RegExp(pattern);
  const tags = new Set();
  for (const raw of String(refsText ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const ref = line.split(/\s+/).at(-1) ?? "";
    if (!ref.startsWith("refs/tags/")) continue;
    let name = ref.slice("refs/tags/".length);
    if (name.endsWith("^{}")) name = name.slice(0, -3);
    if (matcher.test(name)) tags.add(name);
  }
  return [...tags].sort();
}

/**
 * DEC-317 (a23) and (a36)(2)'s first-publish guard.
 *
 * `first-publish` ONLY when the repository has no release tag matching `tagPattern` AND npm's
 * answer is the structured E404 error code (`reason: "e404"`) or the DEC-325 (a1) reservation stub
 * (`reason: "reservation"`, version 0.0.0 with the exact reservation deprecation message). A
 * resolved non-reservation version (0.0.0 included) is `previous`; every other answer -- non-E404,
 * empty/malformed, E404 or a reservation with a release tag present, or a tag read that failed --
 * is `failed`, so the job fails closed rather than silently dropping the previous-release control.
 *
 * @returns {{ kind: "previous", version: string } | { kind: "first-publish", reason: "e404" | "reservation" } | { kind: "failed", message: string }}
 */
export function decidePreviousRelease({
  npmStatus,
  npmStdout = "",
  npmStderr = "",
  tagsStatus = 0,
  tagsStdout = "",
  tagsStderr = "",
  tagPattern = RELEASE_TAG_PATTERN,
}) {
  const view = classifyRegistryView({ status: npmStatus, stdout: npmStdout, stderr: npmStderr });
  if (view.kind === "version") return { kind: "previous", version: view.version };
  if (view.kind === "failed") return view;
  // view.kind is "e404" or "reservation": both need the release-tag signal before first publish.
  const reservation = view.kind === "reservation";
  const npmDescription = reservation
    ? "npm view reports the deprecated 0.0.0 reservation stub (DEC-325 (a1))"
    : "npm view reports E404";
  if (tagsStatus !== 0) {
    const firstErrorLine =
      String(tagsStderr ?? "")
        .split(/\r?\n/)
        .find((line) => line.trim() !== "") ?? "";
    return {
      kind: "failed",
      message:
        `${npmDescription}, but the release tags could not be read ` +
        `(git ls-remote --tags exited ${tagsStatus}${firstErrorLine === "" ? "" : `: ${show(firstErrorLine)}`}); ` +
        (reservation
          ? "without the release-tag signal this reservation cannot be told from the state after a release, so failing closed"
          : "without that second signal a first publish cannot be told from a registry fault, so failing closed"),
    };
  }
  const tags = releaseTagsIn(tagsStdout, tagPattern);
  if (tags.length > 0) {
    return {
      kind: "failed",
      message:
        `${npmDescription}, but the repository has release tag(s) ` +
        `${tags.map(show).join(", ")} matching ${show(tagPattern)}: a previous release exists, ` +
        `so this ${reservation ? "reservation" : "E404"} is not a first publish; failing closed rather than dropping the previous-release control`,
    };
  }
  return { kind: "first-publish", reason: reservation ? "reservation" : "e404" };
}

const USAGE = "usage: node scripts/release-gate-probe.mjs --binary <path> --expect present|absent";

/** @type {Array<[string, string]>} */
const RESOLVE_FLAGS = [
  ["--npm-rc", "npmRc"],
  ["--npm-stdout", "npmStdoutPath"],
  ["--npm-stderr", "npmStderrPath"],
  ["--tags-rc", "tagsRc"],
  ["--tags-stdout", "tagsStdoutPath"],
  ["--tags-stderr", "tagsStderrPath"],
  ["--tag-pattern", "tagPattern"],
];

const RESOLVE_USAGE =
  "usage: node scripts/release-gate-probe.mjs resolve-previous --npm-rc <int> --npm-stdout <file> --npm-stderr <file> --tags-rc <int> --tags-stdout <file> --tags-stderr <file> --tag-pattern <regex>";

function parseResolvePreviousArgs(argv) {
  /** @type {Map<string, string>} */
  const options = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const flag = RESOLVE_FLAGS.find(([name]) => name === arg);
    if (flag === undefined) throw new Error(`unknown argument: ${arg}`);
    const value = argv[++i] ?? "";
    if (value === "") throw new Error(`${arg} needs a value`);
    options.set(flag[1], value);
  }
  /** @param {string} key */
  const get = (key) => {
    const value = options.get(key);
    if (value === undefined) {
      const flag = RESOLVE_FLAGS.find(([, name]) => name === key)?.[0] ?? key;
      throw new Error(`${flag} is required`);
    }
    return value;
  };
  for (const [flag, key] of RESOLVE_FLAGS) {
    if (!options.has(key)) throw new Error(`${flag} is required`);
  }
  const npmRc = get("npmRc");
  const tagsRc = get("tagsRc");
  /** @type {Array<[string, string]>} */
  const integerFlags = [
    ["--npm-rc", npmRc],
    ["--tags-rc", tagsRc],
  ];
  for (const [flag, value] of integerFlags) {
    if (!/^[0-9]+$/.test(value)) {
      throw new Error(`${flag} must be a non-negative integer (got ${JSON.stringify(value)})`);
    }
  }
  const tagPattern = get("tagPattern");
  try {
    new RegExp(tagPattern);
  } catch (error) {
    throw new Error(`--tag-pattern is not a valid regular expression: ${messageOf(error)}`);
  }
  return {
    npmRc: Number(npmRc),
    npmStdoutPath: get("npmStdoutPath"),
    npmStderrPath: get("npmStderrPath"),
    tagsRc: Number(tagsRc),
    tagsStdoutPath: get("tagsStdoutPath"),
    tagsStderrPath: get("tagsStderrPath"),
    tagPattern,
  };
}

function mainResolvePrevious(argv, { out, err, read }) {
  let opts;
  try {
    opts = parseResolvePreviousArgs(argv);
  } catch (error) {
    err(`::error::${workflowCommandData(messageOf(error))}`);
    err(RESOLVE_USAGE);
    return 2;
  }
  let decision;
  try {
    decision = decidePreviousRelease({
      npmStatus: opts.npmRc,
      npmStdout: read(opts.npmStdoutPath),
      npmStderr: read(opts.npmStderrPath),
      tagsStatus: opts.tagsRc,
      tagsStdout: read(opts.tagsStdoutPath),
      tagsStderr: read(opts.tagsStderrPath),
      tagPattern: opts.tagPattern,
    });
  } catch (error) {
    err(
      `::error::${workflowCommandData(`release gate probe: could not resolve the previous release: ${messageOf(error)}`)}`,
    );
    return 2;
  }
  if (decision.kind === "previous") {
    out(`previous ${decision.version}`);
    return 0;
  }
  if (decision.kind === "first-publish") {
    out(decision.reason === "reservation" ? "first-publish-reservation" : "first-publish");
    return 0;
  }
  err(`::error::${workflowCommandData(`release gate probe: ${decision.message}`)}`);
  return 1;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Parse the CLI. Returns a resolved absolute path. Throws a usage error on any problem. */
export function parseArgs(argv) {
  /** @type {{ binary: string | null; expect: string | null }} */
  const options = { binary: null, expect: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--binary" || arg === "--expect") {
      const value = argv[++i] ?? "";
      if (value === "") throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.binary === null) throw new Error("--binary is required");
  if (options.expect !== "present" && options.expect !== "absent") {
    throw new Error(`--expect must be "present" or "absent" (got ${JSON.stringify(options.expect)})`);
  }
  options.binary = resolve(options.binary);
  return options;
}

const textOf = (stream) => (typeof stream === "string" ? stream : "");

/** Both streams of a run, for the operator to read. */
function streamsOf(result) {
  return [textOf(result.stdout), textOf(result.stderr)]
    .filter((stream) => stream.trim() !== "")
    .join("\n")
    .trim();
}

const linesOf = (text) => text.split(/\r?\n/).map((line) => line.trim());

/** True when some whole line of `output` equals `line`. Split CRLF-aware: win32 binaries print `\r\n`. */
export function hasLine(output, line) {
  return linesOf(output).includes(line);
}

const hasLineStarting = (output, prefix) => linesOf(output).some((line) => line.startsWith(prefix));

/**
 * Inherited variables that point Git at another repository (`git rev-parse --local-env-vars`, plus
 * the namespace, template and attribute-source overrides) or hand it settings.
 */
const INHERITED_GIT = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_ATTR_SOURCE",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_TEMPLATE_DIR",
  "GIT_WORK_TREE",
];

/** The environment of every call: plugin detection off, and Git without user or system settings. */
function probeEnv(dir) {
  const env = { ...process.env };
  for (const name of INHERITED_GIT) delete env[name];
  return {
    ...env,
    OPUM_CONTEXT_AGENT_PLUGINS: "off",
    LORE_AGENT_PLUGINS: "off",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(dir, "no-settings"),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "release probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "release probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
}

/** The options every call shares: no shell. */
const spawnOptions = (cwd, env) => ({
  cwd,
  encoding: /** @type {"utf8"} */ ("utf8"),
  windowsHide: true,
  env,
});

const page = (frontmatter, body) => `---\n${frontmatter}\n---\n\n${body}\n`;

/** Build the Git repository in `dir`: branch `healthy`, and branch `stored` with one more page. */
function writeProject(dir, env) {
  const root = join(dir, "project");
  const noSettings = join(dir, "no-settings");
  const noHooks = join(dir, "no-hooks");
  mkdirSync(join(root, ".opum", "context"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(noHooks);
  writeFileSync(noSettings, "");
  const git = (...args) => {
    const settings = [
      "user.name=release probe",
      "user.email=probe@example.invalid",
      "commit.gpgsign=false",
      "core.autocrlf=false",
      `core.hooksPath=${noHooks}`,
      `core.attributesFile=${noSettings}`,
      `core.excludesFile=${noSettings}`,
    ].flatMap((setting) => ["-c", setting]);
    const result = spawnSync("git", [...settings, ...args], spawnOptions(root, env));
    if (result.error || result.status !== 0) {
      const detail = result.error ? messageOf(result.error) : `exit ${result.status}: ${streamsOf(result)}`;
      throw new Error(`git ${args.join(" ")} failed (${detail})`);
    }
  };
  const commit = (message) => {
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
  };
  writeFileSync(join(root, ".opum", "context", "config.toml"), 'root = "docs"\n');
  writeFileSync(join(root, "docs", "index.md"), "# Docs\n");
  writeFileSync(
    join(root, "docs", "healthy.md"),
    page("type: Reference\ntitle: Healthy\nsummary: Healthy page.", `# Healthy\n\n${PROBE_WORD} lives here.`),
  );
  git("init", "--quiet", `--template=${noHooks}`);
  git("symbolic-ref", "HEAD", "refs/heads/healthy");
  commit("healthy");
  git("checkout", "--quiet", "-b", "stored");
  writeFileSync(join(root, "docs", "stored.md"), STORED_PAGE);
  commit("stored");
  git("checkout", "--quiet", "healthy");
  return root;
}

const queryArgs = (ref, json = false) => ["query", PROBE_WORD, `--across-refs=${ref}`, ...(json ? ["--json"] : [])];

/**
 * Whether `stderr` is the `--json` drift envelope for the `stored` branch whose unread reason names
 * the stored page and Git LFS. Any other reason — an archive that cannot be read, a missing page,
 * a plain-text diagnostic — is not this feature.
 */
function namesStoredPageAndLfs(stderr) {
  let envelope;
  try {
    envelope = JSON.parse(stderr);
  } catch {
    return false;
  }
  const entries = envelope?.input?.coverage?.refsUnreadable;
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (entry) =>
      typeof entry?.reason === "string" &&
      entry.reason.includes(STORED_DOC_PATH) &&
      entry.reason.includes(STORED_FILTER),
  );
}

export function runProbe({
  binary,
  expect,
  spawn = spawnSync,
  makeDir = () => mkdtempSync(join(tmpdir(), "lore-release-gate-probe-")),
  removeDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
}) {
  const dir = makeDir();
  try {
    const env = probeEnv(dir);
    const root = writeProject(dir, env);
    /** @type {any} set by the first pass of the loop, which always has two refs */
    let checked;
    for (const ref of REFS) {
      const json = expect === "present" && ref === "stored";
      const result = spawn(binary, queryArgs(ref, json), spawnOptions(root, env));
      const output = streamsOf(result);
      if (result.error) {
        const detail = messageOf(result.error);
        return { ok: false, kind: "spawn-error", exitCode: null, signature: false, output, detail };
      }
      const exitCode = result.status;
      const stdout = textOf(result.stdout);
      const signature = hasLine(stdout, ABSENT_SIGNATURE);
      if (!Number.isInteger(exitCode)) {
        // Killed by a signal, or otherwise ended without a status. NOT an exit status: the
        // process may well have printed the signature before it died, and accepting that would
        // let the negative control pass without ever having measured an answer.
        return { ok: false, kind: "no-status", exitCode: null, signal: result.signal ?? null, signature, output };
      }
      checked = { exitCode, signature, output, stdout, stderr: textOf(result.stderr) };
      if (ref === "healthy" && !(exitCode === 0 && hasLineStarting(stdout, HIT) && signature)) {
        return { ok: false, kind: "control-failed", exitCode, signature, output };
      }
    }
    const { exitCode, signature, output, stdout, stderr } = checked;
    const ok =
      expect === "present"
        ? exitCode === 6 && stdout.trim() === "" && namesStoredPageAndLfs(stderr)
        : exitCode === 0 && hasLineStarting(stdout, HIT) && signature;
    return { ok, kind: "ran", exitCode, signature, output };
  } finally {
    removeDir(dir);
  }
}

/** Only reached for `kind: "ran"` and `"control-failed"`, where the status is an integer. */
function describeExit(exitCode) {
  return `exited ${exitCode}`;
}

/**
 * @param {string[]} argv
 * @param {{
 *   out?: (line: string) => void,
 *   err?: (line: string) => void,
 *   spawn?: any,
 *   makeDir?: () => string,
 *   removeDir?: (dir: string) => void,
 *   read?: (path: string) => string,
 * }} [io]
 */
export function main(argv, { out = console.log, err = console.error, ...seams } = {}) {
  if (argv[0] === "resolve-previous") {
    return mainResolvePrevious(argv.slice(1), {
      out,
      err,
      read: seams.read ?? ((path) => readFileSync(path, "utf8")),
    });
  }
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err(`::error::${messageOf(error)}`);
    err(USAGE);
    return 2;
  }

  let result;
  try {
    result = runProbe({ ...args, ...seams });
  } catch (error) {
    err(`::error::release gate probe measured nothing for ${args.binary}: ${messageOf(error)}`);
    return 2;
  }

  if (result.kind === "spawn-error") {
    err(`::error::release gate probe could not run a binary (${args.binary}): ${result.detail}`);
    return 2;
  }

  const command = (ref, json = false) => `${args.binary} ${queryArgs(ref, json).join(" ")}`;
  const fail = (code, message, ...rest) => {
    err(`::error::release gate probe: ${message}`);
    if (result.output !== "") err(result.output);
    for (const line of rest) err(line);
    return code;
  };

  // On the present arm the build under release is at fault, so no advice to move the probe.
  if (result.kind === "control-failed") {
    const failed = `${command("healthy")} ${describeExit(result.exitCode)} on the branch with only healthy pages, where both releases must exit 0, print the hit and the line \`${ABSENT_SIGNATURE}\`.`;
    return args.expect === "present"
      ? fail(1, `${failed} The binary this release qualified cannot search a branch of healthy pages.`)
      : fail(
          1,
          `${failed} A previous release that fails there too proves nothing about the probed feature.`,
          STALE_CONTROL_GUIDANCE,
        );
  }

  if (result.kind === "no-status") {
    return fail(
      2,
      `${command("stored")} or the control before it was terminated by ${result.signal ?? "a signal"} without an exit status. Nothing was measured — a process that never exited cannot satisfy either expectation, so this is never a pass.`,
    );
  }

  if (args.expect === "present") {
    if (result.ok) {
      out(`release gate probe: ${command("stored", true)} reported the branch as unread (${PROBED_FEATURE})`);
      return 0;
    }
    return fail(
      1,
      `${command("stored", true)} ${describeExit(result.exitCode)}; --expect present requires exit 6, nothing on stdout and a --json error envelope whose coverage.refsUnreadable reason names \`${STORED_DOC_PATH}\` and \`${STORED_FILTER}\` (${PROBED_FEATURE}). The release tree or its qualified artifact is not the code this gate was written against.`,
    );
  }

  if (result.ok) {
    out(
      `release gate probe: ${command("stored")} ${describeExit(result.exitCode)} with the hit and the exact line of the previous release, as required`,
    );
    return 0;
  }

  return fail(
    1,
    `${command("stored")} ${describeExit(result.exitCode)}, but --expect absent requires exit 0, the hit and the exact stdout line \`${ABSENT_SIGNATURE}\`. A release that reports the branch as unread has the feature; a failure for an UNRELATED reason (a crash or a bad install) cannot serve as the negative control.`,
    STALE_CONTROL_GUIDANCE,
  );
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
