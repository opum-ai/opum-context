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
//              run with --expect present: it writes CLAUDE.md in a scratch repository, the file
//              must carry neither the marker rule nor a `**Constitution:**` line, and
//              `agents --check --target claude` must exit 0. The check alone cannot tell: a build
//              without the feature reads the ignored file and then accepts its own CLAUDE.md.
//   PREVIOUS — the platform package at npm's `latest` (deliberately NOT the release-candidate
//              dist-tag), run with --expect absent against files the FRESH binary wrote
//              (--fresh-binary): the same check must exit NONZERO and carry a whole output line
//              equal to `out-of-date CLAUDE.md`.
//
// THE PROBE FEATURE (OCTX-990) is OCTX-970, new in 1.0.1: a Constitution that Git ignores is not
// read by `agents` when its name has a non-ASCII letter. 1.0.0 took Git's quoted spelling of such
// a name (core.quotePath, on by default) for another file, so it read the Constitution. The
// scratch directory holds two repositories, one with `docs/uber.md` and one with `docs/über.md`.
// The plain ASCII one is the control for the control: BOTH binaries must accept it.
// The expected line was captured from the published 1.0.0 program on darwin-arm64 on 2026-12-25.
//
// THE NEGATIVE CONTROL ASSERTS A SIGNATURE, NOT MERELY A NONZERO EXIT. Any crash satisfies
// "nonzero"; only output carrying the EXACT line shows the PREVIOUS release failed for the reason
// the gate is about. An unrelated breakage (a bad install, a crash on startup) therefore fails
// the gate rather than masquerading as the control — and so does a process killed by a signal,
// which has no exit status to read.
//
// THE PROBE IS DELIBERATELY SELF-OBSOLESCING. Once the previous release has the probed feature,
// the control can no longer fail for the asserted reason: the gate goes red and the release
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
// path with spaces is one argument. `OPUM_CONTEXT_AGENT_PLUGINS=off` (and the legacy `LORE_AGENT_PLUGINS=off`, for the pre-rebrand binaries this probe also reads) keeps `agents --check` from invoking
// a runtime's `plugin list` (a 15s wait on a runner that has none). The scratch directory is
// created under the OS temp dir and removed afterwards; nothing is written to the checkout.
//
// EXIT CODES
//   0  the expectation held
//   1  it did not: the fresh binary failed `agents --check` or read the ignored file, the
//      previous binary passed the check, failed it without the exact signature, or failed on
//      the plain ASCII name too
//   2  usage error, a binary could not be run, `git init` failed, the fresh binary could not
//      write CLAUDE.md (or, for `absent`, read the ignored file), or a process ended without
//      an exit status (killed by a signal) — nothing was measured, which is never a pass

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isMain } from "./is-main.mjs";

/** The feature the probe measures, named in the operator-facing messages. */
const PROBED_FEATURE = "the recognition of ignored files with non-ASCII names";

/** The rule in both scratch Constitutions; a CLAUDE.md that carries it read an ignored file. */
export const MARKER_RULE = "zzreleaseprobemarker";

/** `agents` opens its Constitution entry with this, so a CLAUDE.md that carries it read one too. */
const CONSTITUTION_LINE = "**Constitution:**";

/** The two repositories inside the scratch directory. The names are written by node, never a shell. */
const CONTROL = { dir: "ascii", name: "uber.md" };
const PROBE = { dir: "non-ascii", name: "\u00fcber.md" };

/**
 * The EXACT line 1.0.0 prints when it reads the ignored Constitution: `out-of-date CLAUDE.md`
 * (captured from the published 1.0.0 program on darwin-arm64 on 2026-12-25). Matched as a WHOLE LINE (output split on LF or CRLF, each line trimmed), never as a substring and
 * never as a regular expression built from a variable — a pattern can silently widen, and this
 * string cannot. If the previous release starts saying something else, the absence arm goes
 * red for the operator to look at, which is the self-obsolescence this gate is meant to
 * surface rather than paper over.
 */
export const ABSENT_SIGNATURE = "out-of-date CLAUDE.md";

/** Printed whenever a failed `absent` arm needs the release author to move the probe forward. */
export const STALE_CONTROL_GUIDANCE =
  "The release probe is SELF-OBSOLESCING: the previous release is expected to REJECT the feature this release added. If it ACCEPTS it, the probe has aged out and no longer distinguishes a fresh build from the previous one. Update scripts/release-gate-probe.mjs and the release-gate-probe job to probe a feature that is NEW in this release, then re-run.";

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

const USAGE =
  "usage: node scripts/release-gate-probe.mjs --binary <path> --expect present|absent [--fresh-binary <path>] (--fresh-binary is required for absent)";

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

/**
 * Parse the CLI. Returns resolved absolute paths. Throws a usage error on any problem; `absent`
 * needs --fresh-binary because the previous release is checked against files THIS release wrote.
 */
export function parseArgs(argv) {
  /** @type {{ binary: string | null; expect: string | null; freshBinary: string | null }} */
  const options = { binary: null, expect: null, freshBinary: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--binary" || arg === "--expect" || arg === "--fresh-binary") {
      const value = argv[++i] ?? "";
      if (value === "") throw new Error(`${arg} needs a value`);
      options[arg === "--fresh-binary" ? "freshBinary" : arg.slice(2)] = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.binary === null) throw new Error("--binary is required");
  if (options.expect !== "present" && options.expect !== "absent") {
    throw new Error(`--expect must be "present" or "absent" (got ${JSON.stringify(options.expect)})`);
  }
  if (options.expect === "absent" && options.freshBinary === null) {
    throw new Error("--fresh-binary is required with --expect absent");
  }
  options.binary = resolve(options.binary);
  if (options.freshBinary !== null) options.freshBinary = resolve(options.freshBinary);
  return options;
}

function streamsOf(result) {
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  return [stdout, stderr]
    .filter((stream) => stream.trim() !== "")
    .join("\n")
    .trim();
}

/** True when some whole line of `output` equals `line`. Split CRLF-aware: win32 binaries print `\r\n`. */
export function hasLine(output, line) {
  return output.split(/\r?\n/).some((candidate) => candidate.trim() === line);
}

/**
 * The options every call shares: no shell, plugin detection off, and no Git settings from the
 * runner. core.quotePath must stay at its default: its quoting of non-ASCII names is what 1.0.0
 * trips over, so a runner that turned it off would make 1.0.0 pass.
 */
const spawnOptions = (cwd, gitConfig) => ({
  cwd,
  encoding: /** @type {"utf8"} */ ("utf8"),
  windowsHide: true,
  env: {
    ...process.env,
    OPUM_CONTEXT_AGENT_PLUGINS: "off",
    LORE_AGENT_PLUGINS: "off",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
  },
});

/** A bundle whose one Constitution, `docs/<name>`, is ignored by its exact name. */
function writeRepository(root, name) {
  mkdirSync(join(root, ".opum", "context"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, ".opum", "context", "config.toml"), 'root = "docs"\n');
  writeFileSync(join(root, ".gitignore"), `docs/${name}\n`);
  writeFileSync(join(root, "docs", "index.md"), "# Docs\n");
  writeFileSync(
    join(root, "docs", name),
    `---\ntype: Constitution\ntitle: C\nsummary: C.\nversion: 1.0.0\n---\n\n# C\n\n## Principles\n\n### P1. Marker\n\nIt MUST ${MARKER_RULE}.\n`,
  );
}

/**
 * A result that stops the probe before (or instead of) a verdict on the signature.
 *
 * @param {import("./release-gate-probe.d.mts").ProbeResult["kind"]} kind
 * @param {{ exitCode?: number | null, output?: string, detail?: string }} [fields]
 * @returns {import("./release-gate-probe.d.mts").ProbeResult}
 */
function stopped(kind, { exitCode = null, output = "", ...rest } = {}) {
  return { ok: false, kind, exitCode, signature: false, output, ...rest };
}

/**
 * In each of the two scratch repositories, write CLAUDE.md with the FRESH binary, then run
 * `<binary> agents --check --target claude` and decide whether the expectation holds.
 *
 * The files are always written by the fresh binary (for `present` that is `binary` itself), so
 * both arms judge the SAME bytes. "spawn-error", "git-error", "fixture-error" and "no-status" mean
 * nothing was measured. "old-build" is a fresh binary that read the ignored file; "control-failed"
 * is a previous release that does not accept the plain ASCII repository either.
 *
 * `spawn` and `git` are child_process.spawnSync seams, so every arm is testable on every platform.
 * `makeDir`/`removeDir` are the scratch-directory seam.
 */
export function runProbe({
  binary,
  expect,
  freshBinary = binary,
  spawn = spawnSync,
  git = spawnSync,
  makeDir = () => mkdtempSync(join(tmpdir(), "lore-release-gate-probe-")),
  removeDir = (dir) => rmSync(dir, { recursive: true, force: true }),
}) {
  const dir = makeDir();
  try {
    const gitConfig = join(dir, "gitconfig");
    writeFileSync(gitConfig, "");
    /** @type {any} set by the first pass of the loop, which always has two repositories */
    let checked;
    for (const repository of [CONTROL, PROBE]) {
      const root = join(dir, repository.dir);
      writeRepository(root, repository.name);
      const options = spawnOptions(root, gitConfig);
      const initialised = git("git", ["init", "-q"], options);
      if (initialised.error) return stopped("git-error", { output: messageOf(initialised.error) });
      if (initialised.status !== 0) {
        return stopped("git-error", { exitCode: initialised.status, output: streamsOf(initialised) });
      }

      const written = spawn(expect === "present" ? binary : freshBinary, ["agents", "--target", "claude"], options);
      if (written.error) return stopped("spawn-error", { detail: messageOf(written.error) });
      const file = join(root, "CLAUDE.md");
      if (written.status !== 0 || !existsSync(file)) {
        return stopped("fixture-error", {
          exitCode: Number.isInteger(written.status) ? written.status : null,
          output: streamsOf(written),
        });
      }
      const text = readFileSync(file, "utf8");
      if (text.includes(MARKER_RULE) || text.includes(CONSTITUTION_LINE)) {
        const output = `CLAUDE.md in the ${repository.dir} repository carries the ignored docs/${repository.name}`;
        return stopped("old-build", { exitCode: 0, output });
      }

      const result = spawn(binary, ["agents", "--check", "--target", "claude"], options);
      const output = streamsOf(result);
      if (result.error) return stopped("spawn-error", { output, detail: messageOf(result.error) });
      const exitCode = result.status;
      const signature = hasLine(output, ABSENT_SIGNATURE);
      if (!Number.isInteger(exitCode)) {
        // Killed by a signal, or otherwise ended without a status. NOT a nonzero exit: the
        // process may well have printed the signature before it died, and accepting that would
        // let the negative control pass without ever having measured a rejection.
        return { ok: false, kind: "no-status", exitCode: null, signal: result.signal ?? null, signature, output };
      }
      checked = { exitCode, signature, output };
      if (repository === CONTROL && exitCode !== 0) {
        return { ok: false, kind: expect === "present" ? "ran" : "control-failed", ...checked };
      }
    }
    const ok = expect === "present" ? checked.exitCode === 0 : checked.exitCode !== 0 && checked.signature;
    return { ok, kind: "ran", ...checked };
  } finally {
    removeDir(dir);
  }
}

/** Only reached for `kind: "ran"`, where the status is an integer. */
function describeExit(exitCode) {
  return `exited ${exitCode}`;
}

/**
 * @param {string[]} argv
 * @param {{
 *   out?: (line: string) => void,
 *   err?: (line: string) => void,
 *   spawn?: any,
 *   git?: any,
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
    err(`::error::release gate probe could not run ${args.binary}: ${messageOf(error)}`);
    return 2;
  }

  if (result.kind === "spawn-error") {
    err(`::error::release gate probe could not run a binary (${args.binary}): ${result.detail}`);
    return 2;
  }

  const command = `${args.binary} agents --check --target claude`;
  const writer = args.expect === "present" ? args.binary : args.freshBinary;

  if (result.kind === "git-error") {
    err(
      `::error::release gate probe: \`git init\` failed in the scratch directory (exit ${result.exitCode ?? "none"}). Nothing was measured, so this is never a pass.`,
    );
    if (result.output !== "") err(result.output);
    return 2;
  }

  if (result.kind === "fixture-error") {
    err(
      `::error::release gate probe: the fresh binary ${writer} could not write the agent file it was asked to (exit ${result.exitCode ?? "none"}). Nothing was measured — a probe without a file to check cannot satisfy either expectation, so this is never a pass.`,
    );
    if (result.output !== "") err(result.output);
    return 2;
  }

  // The build under release is at fault here, on either arm, so no advice to move the probe.
  if (result.kind === "old-build") {
    err(
      `::error::release gate probe: ${writer}: this build reads a Constitution that Git ignores; it is an old build or the feature is missing (${PROBED_FEATURE}).`,
    );
    err(result.output);
    return args.expect === "present" ? 1 : 2;
  }

  if (result.kind === "control-failed") {
    err(
      `::error::release gate probe: ${command} ${describeExit(result.exitCode)} on the repository with a plain ASCII name, where both releases must agree. A previous release that fails there too proves nothing about the probed feature.`,
    );
    if (result.output !== "") err(result.output);
    err(STALE_CONTROL_GUIDANCE);
    return 1;
  }

  if (result.kind === "no-status") {
    err(
      `::error::release gate probe: ${command} was terminated by ${result.signal ?? "a signal"} without an exit status. Nothing was measured — a process that never exited cannot satisfy either expectation, so this is never a pass.`,
    );
    if (result.output !== "") err(result.output);
    return 2;
  }

  if (args.expect === "present") {
    if (result.ok) {
      out(`release gate probe: ${command} exited 0, as required (${PROBED_FEATURE} is present)`);
      return 0;
    }
    err(
      `::error::release gate probe: ${command} ${describeExit(result.exitCode)}, but --expect present requires exit 0. The binary this release qualified must accept a file it wrote itself (${PROBED_FEATURE}); the release tree or its qualified artifact is not the code this gate was written against.`,
    );
    if (result.output !== "") err(result.output);
    return 1;
  }

  if (result.ok) {
    out(
      `release gate probe: ${command} ${describeExit(result.exitCode)} and carried the exact line ${ABSENT_SIGNATURE}, as required (the previous release rejects it)`,
    );
    return 0;
  }

  if (result.exitCode === 0) {
    err(
      `::error::release gate probe: ${command} exited 0, but --expect absent requires a nonzero exit whose output carries the exact line ${ABSENT_SIGNATURE}. The previous release ACCEPTED the probed feature, so the negative control proved nothing.`,
    );
  } else {
    err(
      `::error::release gate probe: ${command} ${describeExit(result.exitCode)}, but its output does not carry the exact line ${ABSENT_SIGNATURE}. A nonzero exit for an UNRELATED reason — a crash, a bad install, or the feature merely being mentioned — cannot serve as the negative control, so the gate cannot claim the previous release rejected the feature.`,
    );
  }
  if (result.output !== "") err(result.output);
  err(STALE_CONTROL_GUIDANCE);
  return 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
