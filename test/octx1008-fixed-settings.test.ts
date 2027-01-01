/**
 * octx1008-fixed-settings.test.ts — Context asks git with fixed settings (OCTX-1008).
 *
 * Context fixes these settings while it asks git — `core.fsmonitor`, `core.hooksPath`,
 * `log.showSignature`, `safe.bareRepository`, `core.attributesFile`, the configured filter
 * drivers, and the transport settings — and with them fixed no monitor, hook, signature, filter
 * or transport program starts, and the index keeps its bytes. These tests build a repository that
 * names a marker program for each fixed setting, run the real questions through the real seams,
 * and hold that no marker appears. A control runs a plain git command in the same repository and
 * starts the markers it would start, so a marker that stays silent proves the fixed settings
 * rather than a marker that never was. Each protection also has a test that goes red without it.
 *
 * The marker programs are shell scripts, so none of these can run on Windows.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BacklogSpawn, createBacklogAdapter } from "../src/adapters/backlog";
import * as gitAdapter from "../src/adapters/git";
import {
  FIXED_QUESTION_CONFIG,
  filterOffArgs,
  gitFilterDrivers,
  gitPlan,
  gitQuestion,
  gitQuestionArgs,
  gitQuestionEnv,
  gitWrite,
  parseFilterDriverNames,
} from "../src/adapters/git";
import { planStart } from "../src/adapters/start-program";
import { backlogRemovalReadiness } from "../src/backlog-archive";
import { gitIgnoredEntries } from "../src/commands/discover";
import { commandInputHash, realGitRunner } from "../src/core/advisory-lock";
import { realCrossRefGit } from "../src/core/cross-ref";
import { migrateDataDirectory } from "../src/core/migrate";
import { bunGitSpawn, commitBacklogIfDirty } from "../src/state";

const MARKER_ENV = "OCTX1008_MARKER";
const HOME_ENV = "OCTX1008_TEST_HOME";

let root: string;
let bin: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "octx1008-"));
  bin = join(root, "bin");
  home = join(root, "home");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The process environment the real questions read: own HOME, no global config, the marker file. */
function withQuestionEnv<T>(marker: string, work: () => T | Promise<T>): T | Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const name of [
    MARKER_ENV,
    HOME_ENV,
    "HOME",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_TERMINAL_PROMPT",
  ]) {
    saved[name] = process.env[name];
  }
  const restore = (): void => {
    for (const name of Object.keys(saved)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
  process.env[MARKER_ENV] = marker;
  process.env[HOME_ENV] = home;
  process.env.HOME = home;
  // GitHub's Ubuntu sets it, and Git would read the attributes there instead of in this HOME.
  delete process.env.XDG_CONFIG_HOME;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  try {
    const result = work();
    if (result instanceof Promise) {
      return result.then(
        (value) => {
          restore();
          return value;
        },
        (error: unknown) => {
          restore();
          throw error;
        },
      );
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

/** A marker program: appends its name to the marker file and exits 0. */
function markerProgram(name: string): string {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\nprintf '${name}\\n' >> "$OCTX1008_MARKER"\nexit 0\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A marker program that also passes its stdin through, so a filtered file keeps its bytes. */
function passThroughMarker(name: string): string {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\nprintf '${name}\\n' >> "$OCTX1008_MARKER"\nexec cat\n`);
  chmodSync(path, 0o755);
  return path;
}

/** Run real git in `cwd`; the caller sets the marker environment first. */
function git(cwd: string, ...args: string[]): string {
  const proc = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
  if (proc.status !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr}`);
  return proc.stdout;
}

/** The marker lines a command started, sorted; empty when none ran. */
function markers(marker: string): string[] {
  try {
    return readFileSync(marker, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .sort();
  } catch {
    return [];
  }
}

/**
 * A repository whose settings name a marker program for everything a question could start:
 * filter clean/smudge/process (`spy`, applied by both `.gitattributes` and
 * `.git/info/attributes`), `core.fsmonitor`, `core.hooksPath` with a `post-index-change` hook,
 * and `log.showSignature=true` with `gpg.program` — plus a hand-built signed commit for the
 * signature check to run on. A changed tracked file and one untracked file are left in the tree.
 * With `passThrough` the filter markers also pass their stdin through, so a filtered file keeps
 * its bytes.
 */
function markerRepo(slug: string, options: { readonly passThrough?: boolean } = {}): { cwd: string; marker: string } {
  const marker = join(root, `${slug}-marker.txt`);
  const cwd = join(root, slug);
  mkdirSync(cwd, { recursive: true });
  const filter = options.passThrough === true ? passThroughMarker : markerProgram;
  withQuestionEnv(marker, () => {
    git(cwd, "init", "-q", "--initial-branch=main");
    git(cwd, "config", "user.email", "t@example.test");
    git(cwd, "config", "user.name", "T");
    git(cwd, "config", "filter.spy.clean", filter("clean"));
    git(cwd, "config", "filter.spy.smudge", filter("smudge"));
    // Always the one that reads its input: an older Git dies when this program ends unread.
    git(cwd, "config", "filter.spy.process", passThroughMarker("process"));
    git(cwd, "config", "core.fsmonitor", markerProgram("fsmon"));
    git(cwd, "config", "core.hooksPath", join(cwd, "hooks"));
    git(cwd, "config", "log.showSignature", "true");
    git(cwd, "config", "gpg.program", markerProgram("gpg"));
    mkdirSync(join(cwd, "hooks"), { recursive: true });
    writeFileSync(
      join(cwd, "hooks", "post-index-change"),
      `#!/bin/sh\nprintf 'hook\\n' >> "$OCTX1008_MARKER"\nexit 0\n`,
    );
    chmodSync(join(cwd, "hooks", "post-index-change"), 0o755);
    writeFileSync(join(cwd, ".gitattributes"), "* filter=spy\n");
    writeFileSync(join(cwd, ".git", "info", "attributes"), "* filter=spy\n");
    writeFileSync(join(cwd, "tracked.txt"), "tracked\n");
    writeFileSync(join(cwd, "untracked.txt"), "untracked\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "init");
    // A signed commit, so a signature-checking question would start gpg.program: the commit object
    // carries a gpgsig header, built by hand (no real gpg key is needed to make git TRY).
    const tree = git(cwd, "write-tree").trim();
    const parent = git(cwd, "rev-parse", "HEAD").trim();
    const body = [
      `tree ${tree}`,
      `parent ${parent}`,
      "author T <t@example.test> 1700000000 +0000",
      "committer T <t@example.test> 1700000000 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      "fake",
      " -----END PGP SIGNATURE-----",
      "",
      "signed",
      "",
    ].join("\n");
    const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd,
      env: process.env,
      encoding: "utf8",
      input: body,
    }).stdout.trim();
    git(cwd, "update-ref", "refs/heads/signed", signed);
    writeFileSync(join(cwd, "tracked.txt"), "tracked changed\n"); // a changed tracked file
    writeFileSync(join(cwd, "extra.txt"), "extra\n"); // one untracked file
  });
  rmSync(marker, { force: true }); // the setup's own git calls wrote markers: start clean
  return { cwd, marker };
}

/** The `.git/index` bytes of `cwd`, as a base64 digest. */
function indexBytes(cwd: string): string {
  return readFileSync(join(cwd, ".git", "index")).toString("base64");
}

/** The fixed `-c` pairs minus the pair whose value is `value` (one protection removed). */
function withoutPair(config: readonly string[], value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < config.length; i++) {
    if (config[i] === value) {
      i += 1;
      continue;
    }
    out.push(config[i] ?? "");
  }
  return out;
}

describe.skipIf(process.platform === "win32")("asks with fixed settings", () => {
  test("the key, the ignored-entries, the filter and the archive questions start no marker and keep the index's bytes", () => {
    const { cwd, marker } = markerRepo("fixed");
    withQuestionEnv(marker, () => {
      const before = indexBytes(cwd);
      // The check/sync tree hash (the staged, worktree and untracked questions, plus the
      // object-format question) through the real runner.
      expect(
        commandInputHash({
          root: cwd,
          command: "check",
          args: [],
          mode: "plain",
          stdoutColor: false,
          stderrColor: false,
        }),
      ).not.toBeNull();
      // The ignored-entries question (a status with every filter off by name).
      expect(gitIgnoredEntries(cwd)).not.toBeNull();
      // The filter-driver question and a raw status through the one question.
      expect(gitFilterDrivers(cwd)).toEqual({ kind: "names", names: expect.arrayContaining(["spy"]) });
      const status = gitQuestion(cwd, [
        ...filterOffArgs(["spy"]),
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
      ]);
      expect(status.exitCode).toBe(0);
      expect(markers(marker)).toEqual([]);
      expect(indexBytes(cwd)).toBe(before);
    });
  });

  test("the real cross-ref archive asks with every filter driver off, so no filter program starts", () => {
    const { cwd, marker } = markerRepo("archive-filter");
    withQuestionEnv(marker, () => {
      const sha = git(cwd, "rev-parse", "HEAD").trim();
      // Control: a plain git archive in the same repository starts the driver's program.
      const control = spawnSync("git", ["archive", "--format=zip", "-0", "HEAD", "tracked.txt"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("process");
      rmSync(marker, { force: true });
      const archive = realCrossRefGit().archive(cwd, sha, "tracked.txt");
      expect(archive.ok).toBe(true);
      if (!archive.ok) return;
      expect([...archive.value.keys()]).toEqual(["tracked.txt"]);
      expect(new TextDecoder().decode(archive.value.get("tracked.txt"))).toBe("tracked\n");
      expect(markers(marker)).toEqual([]);
    });
  });

  test("the real cross-ref archive expands no commit placeholders, so no signature program starts", () => {
    const marker = join(root, "archive-subst-marker.txt");
    const cwd = join(root, "archive-subst");
    mkdirSync(join(cwd, "docs"), { recursive: true });
    withQuestionEnv(marker, () => {
      git(cwd, "init", "-q", "--initial-branch=main");
      git(cwd, "config", "user.email", "t@example.test");
      git(cwd, "config", "user.name", "T");
      git(cwd, "config", "gpg.program", markerProgram("gpg"));
      writeFileSync(join(cwd, ".gitattributes"), "docs/** export-subst\n");
      writeFileSync(join(cwd, "docs", "page.md"), "---\ntype: Reference\n---\n$Format:%G?$\n");
      writeFileSync(join(cwd, "docs", "plain.md"), "---\ntype: Reference\n---\nPlain text.\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "c");
      // A signed-looking commit, built by hand (no key or real signature needed): `%G?` asks the
      // configured gpg.program about it.
      const tree = git(cwd, "write-tree").trim();
      const parent = git(cwd, "rev-parse", "HEAD").trim();
      const body = [
        `tree ${tree}`,
        `parent ${parent}`,
        "author T <t@example.test> 1700000000 +0000",
        "committer T <t@example.test> 1700000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        "fake",
        " -----END PGP SIGNATURE-----",
        "",
        "signed",
        "",
      ].join("\n");
      const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd,
        env: process.env,
        encoding: "utf8",
        input: body,
      }).stdout.trim();
      git(cwd, "update-ref", "refs/heads/signed", signed);
      const sha = signed;
      // Control: a plain archive of the COMMIT expands the placeholder and starts the program.
      const control = spawnSync("git", ["archive", "--format=zip", "-0", sha, "docs"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("gpg");
      rmSync(marker, { force: true });
      const archive = realCrossRefGit().archive(cwd, sha, "docs");
      expect(archive.ok).toBe(true);
      if (!archive.ok) return;
      expect([...archive.value.keys()]).toEqual(["docs/", "docs/page.md", "docs/plain.md"]);
      expect(markers(marker)).toEqual([]);
      expect(new TextDecoder().decode(archive.value.get("docs/page.md"))).toContain("$Format:%G?$");
      expect(new TextDecoder().decode(archive.value.get("docs/plain.md"))).toBe(
        "---\ntype: Reference\n---\nPlain text.\n",
      );
    });
  });

  test("the real cross-ref archive refuses a tar.zip.command without starting it", () => {
    const { cwd, marker } = markerRepo("archive-tarzip");
    withQuestionEnv(marker, () => {
      git(cwd, "config", "tar.zip.command", passThroughMarker("zipwriter"));
      const sha = git(cwd, "rev-parse", "HEAD").trim();
      // Control: a plain git archive in the same repository starts the configured writer.
      const control = spawnSync("git", ["archive", "--format=zip", "-0", "HEAD", "tracked.txt"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("zipwriter");
      rmSync(marker, { force: true });
      const archive = realCrossRefGit().archive(cwd, sha, "tracked.txt");
      expect(archive.ok).toBe(false);
      if (archive.ok) return;
      expect(archive.reason).toContain("tar.zip.command");
      expect(markers(marker)).toEqual([]);
    });
  });

  test("backlogRemovalReadiness keeps the project's filters, so the filter program starts and a clean filtered file stays ready", () => {
    const { cwd, marker } = markerRepo("readiness", { passThrough: true });
    withQuestionEnv(marker, () => {
      mkdirSync(join(cwd, "backlog"), { recursive: true });
      writeFileSync(join(cwd, "backlog", "task.md"), "task\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "backlog");
      // A stale stat makes the clean question re-read the file through the driver's program.
      // A set time, and a control that leaves the index as it is: the product's question after it has to re-read too.
      utimesSync(join(cwd, "backlog", "task.md"), 1_700_000_000, 1_700_000_000);
      // Control: a plain git status in the same repository starts the driver's program.
      const control = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("process");
      rmSync(marker, { force: true });
      expect(backlogRemovalReadiness(cwd)).toEqual({ ready: true });
      expect(markers(marker)).toContain("process");
    });
  });

  test("assertWriteReady asks with every filter driver off, so no filter program starts", () => {
    const { cwd, marker } = markerRepo("write-ready", { passThrough: true });
    withQuestionEnv(marker, () => {
      mkdirSync(join(cwd, "backlog"), { recursive: true });
      writeFileSync(join(cwd, "backlog", "task.md"), "task\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "backlog");
      // A set time, and a control that leaves the index as it is: the product's question after it has to re-read too.
      utimesSync(join(cwd, "backlog", "task.md"), 1_700_000_000, 1_700_000_000);
      // Control: a plain git status in the same repository starts the driver's program.
      const control = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("process");
      rmSync(marker, { force: true });
      const neverCalled: BacklogSpawn = async () => ({ exitCode: 0, stdout: "", stderr: "" });
      const adapter = createBacklogAdapter(neverCalled, cwd);
      expect(adapter.assertWriteReady).toBeDefined();
      adapter.assertWriteReady?.();
      expect(markers(marker)).toEqual([]);
    });
  });

  test("bunGitSpawn's questions carry the fixed settings; its status keeps the project's filters", async () => {
    const { cwd, marker } = markerRepo("spawn", { passThrough: true });
    await withQuestionEnv(marker, async () => {
      mkdirSync(join(cwd, "backlog"), { recursive: true });
      writeFileSync(join(cwd, "backlog", "task.md"), "task\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "backlog");
      const now = new Date();
      utimesSync(join(cwd, "backlog", "task.md"), now, now);
      rmSync(marker, { force: true }); // the setup's own writes ran the kept filters: start clean
      const spawn = bunGitSpawn(cwd);
      // A question through the real seam starts no marker.
      const head = await spawn(["rev-parse", "HEAD"]);
      expect(head.exitCode).toBe(0);
      expect(markers(marker)).toEqual([]);
      // The status that decides what the sweep's add/commit store keeps the project's filters, by
      // design (its marker is the control: the programs work), and its other fixes stay: no
      // monitor, hook or signature program starts.
      const status = await spawn(["status", "--porcelain=v1", "-z", "--", ":(literal)backlog/"]);
      expect(status.exitCode).toBe(0);
      const seen = new Set(markers(marker));
      expect([...seen].some((name) => ["clean", "smudge", "process"].includes(name))).toBe(true);
      expect(seen.has("fsmon")).toBe(false);
      expect(seen.has("hook")).toBe(false);
      expect(seen.has("gpg")).toBe(false);
    });
  });

  test("the ignored-entries question switches off a dotted and an empty driver name and refuses `=`", () => {
    const cwd = join(root, "names");
    mkdirSync(cwd, { recursive: true });
    withQuestionEnv(join(root, "names-marker.txt"), () => {
      git(cwd, "init", "-q", "--initial-branch=main");
      git(cwd, "config", "user.email", "t@example.test");
      git(cwd, "config", "user.name", "T");
      git(cwd, "config", "filter.a.b.clean", markerProgram("dotted"));
      git(cwd, "config", "filter.a.b.smudge", markerProgram("dotted-smudge"));
      git(cwd, "config", "filter..clean", markerProgram("empty"));
      git(cwd, "config", "filter..smudge", markerProgram("empty-smudge"));
      writeFileSync(join(cwd, ".gitattributes"), "* filter=a.b\n");
      writeFileSync(join(cwd, "tracked.txt"), "tracked\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "c");
      writeFileSync(join(cwd, "tracked.txt"), "changed\n");
      // A set time, and a control that leaves the index as it is: the control has to re-read the file through the filter.
      utimesSync(join(cwd, "tracked.txt"), 1_700_000_000, 1_700_000_000);
      rmSync(join(root, "names-marker.txt"), { force: true }); // the setup's own git add ran the program too
      // Control: a plain git status in the same repository starts the dotted driver's program.
      const control = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(join(root, "names-marker.txt"))).toContain("dotted");
      rmSync(join(root, "names-marker.txt"), { force: true });
      expect(gitIgnoredEntries(cwd)).not.toBeNull();
      expect(markers(join(root, "names-marker.txt"))).toEqual([]);
      // A driver named `a=b` cannot be switched off by name: the question is refused, not asked.
      git(cwd, "config", "filter.a=b.clean", markerProgram("equals"));
      expect(() => gitIgnoredEntries(cwd)).toThrow(/a=b/);
      expect(markers(join(root, "names-marker.txt"))).toEqual([]);
    });
  });

  test("migrate keeps the project's content filters, and its other fixes stay", async () => {
    const { cwd, marker } = markerRepo("migrate", { passThrough: true });
    await withQuestionEnv(marker, async () => {
      // The driver is named in the GLOBAL attributes file, which is exactly what the fixed
      // settings switch off: `keepFilters` is what keeps it reading.
      rmSync(join(cwd, ".gitattributes"));
      rmSync(join(cwd, ".git", "info", "attributes"));
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "attributes"), "* filter=spy\n");
      mkdirSync(join(cwd, ".lore", "schemas"), { recursive: true });
      mkdirSync(join(cwd, ".lore", "stories"), { recursive: true });
      writeFileSync(join(cwd, ".lore", "schemas", "story.schema.json"), "{}\n");
      writeFileSync(
        join(cwd, ".lore", "stories", "one.md"),
        "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\nfirst\n",
      );
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "bundle");
      // A changed file under the legacy folder: the plan's questions re-read it through the filter.
      writeFileSync(
        join(cwd, ".lore", "stories", "one.md"),
        "---\n# yaml-language-server: $schema=../../.lore/schemas/story.schema.json\n---\nother\n",
      );
      // A set time, and a control that leaves the index as it is: the plan's questions after it have to re-read too.
      utimesSync(join(cwd, ".lore", "stories", "one.md"), 1_700_000_000, 1_700_000_000);
      // Control: a plain git status in the same repository starts the driver's program.
      const control = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1"], {
        cwd,
        encoding: "utf8",
        env: process.env,
      });
      expect(control.status).toBe(0);
      expect(markers(marker)).toContain("process");
      rmSync(marker, { force: true });
      const report = await migrateDataDirectory(cwd, { dryRun: true });
      expect(report.outcome).toBe("planned");
      const seen = new Set(markers(marker));
      expect([...seen].some((name) => ["clean", "smudge", "process"].includes(name))).toBe(true);
      expect(seen.has("fsmon")).toBe(false);
      expect(seen.has("hook")).toBe(false);
      expect(seen.has("gpg")).toBe(false);
    });
  });

  test("the cross-ref fetch asks with lazy fetching and its transports kept", () => {
    const { cwd, marker } = markerRepo("fetch-remote");
    withQuestionEnv(marker, () => {
      const real = gitAdapter.gitQuestion;
      const spy = spyOn(gitAdapter, "gitQuestion").mockImplementation((qCwd, args, options) =>
        real(qCwd, args, options),
      );
      try {
        const fetched = realCrossRefGit().fetch(cwd, "dev");
        expect(fetched.ok).toBe(false); // no remote named origin in the fixture
        expect(spy).toHaveBeenCalledWith(
          cwd,
          expect.arrayContaining(["fetch"]),
          expect.objectContaining({ reachRemote: true }),
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  test("control: a plain git status and a plain git diff DO start them", () => {
    const { cwd, marker } = markerRepo("control");
    withQuestionEnv(marker, () => {
      git(cwd, "status", "--porcelain");
      git(cwd, "diff", "HEAD");
      const seen = markers(marker);
      // The process filter takes over from clean/smudge where it is configured; fsmon, the hook and
      // gpg are each proven by their own red test below.
      expect(seen).toContain("fsmon");
      expect(seen).toContain("hook");
      expect(seen).toContain("process");
    });
  });

  test("fsmonitor: removing `-c core.fsmonitor=` starts the marker on a status question", () => {
    const { cwd, marker } = markerRepo("fsmon-red");
    withQuestionEnv(marker, () => {
      const red = spawnSync(
        "git",
        [
          ...withoutPair(FIXED_QUESTION_CONFIG, "core.fsmonitor="),
          ...filterOffArgs(["spy"]),
          "status",
          "--porcelain=v1",
          "-z",
          "--branch",
          "--untracked-files=all",
        ],
        { cwd, encoding: "utf8", env: process.env },
      );
      expect(red.status).toBe(0);
      expect(markers(marker)).toContain("fsmon");
    });
  });

  test("hooksPath: removing `-c core.hooksPath=/dev/null` lets a post-index-change marker start", () => {
    const { cwd, marker } = markerRepo("hooks-red");
    withQuestionEnv(marker, () => {
      // Without the override AND without the optional-lock guard, a status that refreshes the
      // index runs the repository's post-index-change hook.
      const env = gitQuestionEnv(process.env);
      delete env.GIT_OPTIONAL_LOCKS;
      const red = spawnSync(
        "git",
        [
          ...withoutPair(FIXED_QUESTION_CONFIG, "core.hooksPath=/dev/null"),
          ...filterOffArgs(["spy"]),
          "status",
          "--porcelain=v1",
          "-z",
          "--branch",
          "--untracked-files=all",
        ],
        { cwd, encoding: "utf8", env },
      );
      expect(red.status).toBe(0);
      expect(markers(marker)).toContain("hook");
    });
  });

  test("showSignature: removing `-c log.showSignature=false` starts gpg.program on the signed commit", () => {
    const { cwd, marker } = markerRepo("gpg-red");
    withQuestionEnv(marker, () => {
      const signed = git(cwd, "rev-parse", "refs/heads/signed").trim();
      const red = spawnSync(
        "git",
        [...withoutPair(FIXED_QUESTION_CONFIG, "log.showSignature=false"), "log", "-1", "--format=%s", signed],
        { cwd, encoding: "utf8", env: gitQuestionEnv(process.env) },
      );
      expect(red.status).toBe(0);
      expect(markers(marker)).toContain("gpg");
    });
  });

  test("attributesFile and the env settings: the fixed settings carry them all", () => {
    // On git 2.55 the file beside `$GIT_DIR/info/attributes` is consulted IN ADDITION, so no
    // behavioral red exists for that one pair here; the protection is held by the flags' presence
    // in the one question's settings — remove one and this test goes red. The same holds for the
    // environment settings, which only the system attributes file / a partial clone could prove
    // behaviorally.
    expect(FIXED_QUESTION_CONFIG).toEqual([
      "-c",
      "core.fsmonitor=",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "log.showSignature=false",
      "-c",
      "safe.bareRepository=explicit",
      "-c",
      "core.attributesFile=/dev/null",
    ]);
    const env = gitQuestionEnv({});
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ATTR_NOSYSTEM).toBe("1");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(gitQuestionArgs(["status"])).toEqual([...FIXED_QUESTION_CONFIG, "status"]);
  });

  test("a folder that only looks like a bare repository is not taken for one", () => {
    const cwd = mkdtempSync(join(tmpdir(), "octx1008-bare-"));
    for (const folder of ["objects", "refs/heads"]) mkdirSync(join(cwd, folder), { recursive: true });
    writeFileSync(join(cwd, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(cwd, "config"), "[core]\n\tbare = false\n\tworktree = .\n");
    const ask = (settings: readonly string[]) =>
      spawnSync("git", [...settings, "rev-parse", "--git-dir"], { cwd, env: process.env, encoding: "utf8" });
    expect(ask([]).status).toBe(0);
    expect(ask(FIXED_QUESTION_CONFIG).status).not.toBe(0);
  });

  test("filter names: a dot and an empty name are switched off; `=` and broken bytes are refused", () => {
    expect(parseFilterDriverNames("filter.a.b.clean\0filter..clean\0filter.lfs.process\0")).toEqual({
      kind: "names",
      names: ["", "a.b", "lfs"],
    });
    expect(parseFilterDriverNames("filter.a=b.clean\0")).toEqual({ kind: "unsafe", name: "a=b" });
    expect(parseFilterDriverNames("filter.a\uFFFDb.clean\0")).toEqual({ kind: "unsafe", name: "a\uFFFDb" });
  });
});

// The partial clone's upload-pack helper is a shell script git starts directly (no sh), so Windows
// is out of scope for this one describe.
describe.skipIf(process.platform === "win32")("a partial clone", () => {
  test("the real cross-ref archive reads a ref in a blob:none clone", () => {
    const origin = join(root, "pc-origin");
    mkdirSync(join(origin, "docs"), { recursive: true });
    const helper = join(bin, "upload-pack");
    writeFileSync(helper, '#!/bin/sh\nexec git-upload-pack "$2"\n');
    chmodSync(helper, 0o755);
    const clone = join(root, "pc-clone");
    let oldSha = "";
    let oldBlob = "";
    withQuestionEnv(join(root, "pc-marker.txt"), () => {
      git(origin, "init", "-q", "--initial-branch=main");
      git(origin, "config", "user.email", "t@example.test");
      git(origin, "config", "user.name", "T");
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
      writeFileSync(join(origin, "docs", "story.md"), "old doc\n");
      writeFileSync(join(origin, "story.md"), "other\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", "c1");
      oldSha = git(origin, "rev-parse", "HEAD").trim();
      oldBlob = git(origin, "ls-tree", "-r", oldSha, "docs/story.md").trim().split(/\s+/)[2] ?? "";
      writeFileSync(join(origin, "docs", "story.md"), "new doc\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-qm", "c2");
      const cloned = spawnSync(
        "git",
        [
          "-c",
          "protocol.ext.allow=always",
          "clone",
          "-q",
          "--filter=blob:none",
          `ext::${helper} %s ${join(origin, ".git")}`,
          clone,
        ],
        { encoding: "utf8" },
      );
      expect(cloned.status).toBe(0);
      git(clone, "config", "protocol.ext.allow", "always");
      // The fixture really is partial: the blob of the old ref is not local, and only a lazy fetch
      // brings it.
      const present = spawnSync("git", ["cat-file", "-e", oldBlob], {
        cwd: clone,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      });
      expect(present.status).not.toBe(0);
      const archive = realCrossRefGit().archive(clone, oldSha, "docs");
      expect(archive.ok).toBe(true);
      if (!archive.ok) return;
      expect([...archive.value.keys()]).toEqual(["docs/", "docs/story.md"]);
      expect(new TextDecoder().decode(archive.value.get("docs/story.md"))).toBe("old doc\n");
    });
  });
});

describe("the check/sync key covers the tree without comparing contents", () => {
  const hashOf = (cwd: string): string =>
    commandInputHash({
      root: cwd,
      command: "check",
      args: [],
      mode: "plain",
      stdoutColor: false,
      stderrColor: false,
    }) as string;

  function plainRepo(slug: string): string {
    const cwd = join(root, slug);
    mkdirSync(cwd, { recursive: true });
    withQuestionEnv(join(root, `${slug}-marker.txt`), () => {
      git(cwd, "init", "-q", "--initial-branch=main");
      git(cwd, "config", "user.email", "t@example.test");
      git(cwd, "config", "user.name", "T");
      writeFileSync(join(cwd, "a.txt"), "one\n");
      writeFileSync(join(cwd, "b.txt"), "two\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "c");
    });
    return cwd;
  }

  const touch = (path: string): void => {
    const stat = statSync(path);
    utimesSync(path, stat.atime, stat.mtime);
  };

  test("same for the same state; different for a staged file, a deleted file, a mode, a new untracked file; same after touch", () => {
    const cwd = plainRepo("key");
    const first = hashOf(cwd);
    expect(hashOf(cwd)).toBe(first);

    // Staged change.
    writeFileSync(join(cwd, "a.txt"), "one staged\n");
    withQuestionEnv(join(root, "key-marker.txt"), () => {
      git(cwd, "add", "a.txt");
    });
    expect(hashOf(cwd)).not.toBe(first);
    withQuestionEnv(join(root, "key-marker.txt"), () => {
      git(cwd, "reset", "-q", "HEAD", "a.txt");
    });
    writeFileSync(join(cwd, "a.txt"), "one\n");
    expect(hashOf(cwd)).toBe(first);

    // Deleted file.
    rmSync(join(cwd, "b.txt"));
    const deleted = hashOf(cwd);
    expect(deleted).not.toBe(first);
    writeFileSync(join(cwd, "b.txt"), "two\n");
    expect(hashOf(cwd)).toBe(first);

    // Mode change (git tracks the exec bit on POSIX only).
    if (process.platform !== "win32") {
      withQuestionEnv(join(root, "key-marker.txt"), () => {
        git(cwd, "config", "core.filemode", "true");
      });
      chmodSync(join(cwd, "b.txt"), 0o755);
      expect(hashOf(cwd)).not.toBe(first);
      chmodSync(join(cwd, "b.txt"), 0o644);
      expect(hashOf(cwd)).toBe(first);
    }

    // New untracked file.
    writeFileSync(join(cwd, "new.txt"), "new\n");
    const untracked = hashOf(cwd);
    expect(untracked).not.toBe(first);

    // A new time alone changes nothing.
    touch(join(cwd, "a.txt"));
    expect(hashOf(cwd)).toBe(untracked);
  });

  test("two different same-size edits, and two staged contents without a commit, give different keys", () => {
    const cwd = plainRepo("key-bytes");
    const first = hashOf(cwd);
    writeFileSync(join(cwd, "a.txt"), "ONE\n");
    const sameSizeOne = hashOf(cwd);
    expect(sameSizeOne).not.toBe(first);
    writeFileSync(join(cwd, "a.txt"), "ON3\n");
    const sameSizeTwo = hashOf(cwd);
    expect(sameSizeTwo).not.toBe(sameSizeOne);
    // Staging the committed bytes again restores the first key, then two staged contents without
    // a commit between them differ.
    writeFileSync(join(cwd, "a.txt"), "one\n");
    withQuestionEnv(join(root, "key-bytes-marker.txt"), () => {
      git(cwd, "add", "a.txt");
    });
    expect(hashOf(cwd)).toBe(first);
    writeFileSync(join(cwd, "a.txt"), "one staged\n");
    withQuestionEnv(join(root, "key-bytes-marker.txt"), () => {
      git(cwd, "add", "a.txt");
    });
    const stagedOne = hashOf(cwd);
    writeFileSync(join(cwd, "a.txt"), "one staged twice\n");
    withQuestionEnv(join(root, "key-bytes-marker.txt"), () => {
      git(cwd, "add", "a.txt");
    });
    const stagedTwo = hashOf(cwd);
    expect(stagedTwo).not.toBe(stagedOne);
  });

  test("a tree that holds a submodule is never reused: the key is null", () => {
    const cwd = plainRepo("submodule");
    const sub = join(root, "sub-source");
    mkdirSync(sub, { recursive: true });
    withQuestionEnv(join(root, "submodule-marker.txt"), () => {
      git(sub, "init", "-q", "--initial-branch=main");
      git(sub, "config", "user.email", "t@example.test");
      git(sub, "config", "user.name", "T");
      writeFileSync(join(sub, "s.txt"), "s\n");
      git(sub, "add", "-A");
      git(sub, "commit", "-qm", "s");
      git(cwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod");
      expect(hashOf(cwd)).toBeNull();
    });
  });

  test("a sha256 repository and an unborn HEAD hash too", () => {
    const cwd = join(root, "sha256");
    mkdirSync(cwd, { recursive: true });
    withQuestionEnv(join(root, "sha256-marker.txt"), () => {
      git(cwd, "init", "-q", "--object-format=sha256", "--initial-branch=main");
      git(cwd, "config", "user.email", "t@example.test");
      git(cwd, "config", "user.name", "T");
      writeFileSync(join(cwd, "a.txt"), "one\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "c");
    });
    const first = hashOf(cwd);
    expect(first).not.toBeNull();
    writeFileSync(join(cwd, "a.txt"), "one changed\n");
    expect(hashOf(cwd)).not.toBe(first);

    const unborn = join(root, "unborn");
    mkdirSync(unborn, { recursive: true });
    withQuestionEnv(join(root, "unborn-marker.txt"), () => {
      git(unborn, "init", "-q", "--initial-branch=main");
      git(unborn, "config", "user.email", "t@example.test");
      git(unborn, "config", "user.name", "T");
      writeFileSync(join(unborn, "a.txt"), "one\n");
      git(unborn, "add", "-A");
    });
    const stagedUnborn = hashOf(unborn);
    expect(stagedUnborn).not.toBeNull();
    expect(hashOf(unborn)).toBe(stagedUnborn);
    writeFileSync(join(unborn, "b.txt"), "two\n");
    const withSecondFile = hashOf(unborn);
    expect(withSecondFile).not.toBe(stagedUnborn);
    // A second staged CONTENT of the same file, still without a commit, changes the key too.
    writeFileSync(join(unborn, "a.txt"), "one again\n");
    withQuestionEnv(join(root, "unborn-marker.txt"), () => {
      git(unborn, "add", "a.txt");
    });
    const withSecondContent = hashOf(unborn);
    expect(withSecondContent).not.toBe(withSecondFile);
  });

  test("a linked worktree hashes its own tree, and core.autocrlf=true keeps the key stable", () => {
    const cwd = plainRepo("wt");
    withQuestionEnv(join(root, "wt-marker.txt"), () => {
      git(cwd, "worktree", "add", "-q", "--detach", join(root, "wt-linked"), "HEAD");
    });
    const linked = join(root, "wt-linked");
    const first = hashOf(linked);
    expect(first).not.toBeNull();
    expect(hashOf(linked)).toBe(first);

    withQuestionEnv(join(root, "wt-marker.txt"), () => {
      git(cwd, "config", "core.autocrlf", "true");
    });
    const withCrlf = hashOf(cwd);
    expect(withCrlf).not.toBeNull();
    expect(hashOf(cwd)).toBe(withCrlf);
    touch(join(cwd, "a.txt"));
    expect(hashOf(cwd)).toBe(withCrlf);
  });
});

describe.skipIf(process.platform === "win32")("the one question is the one transport", () => {
  test("the real runner asks through the fixed settings, so an injected seam still sees plain args", () => {
    const { cwd, marker } = markerRepo("runner");
    withQuestionEnv(marker, () => {
      const result = realGitRunner(cwd, ["rev-parse", "--show-toplevel"]);
      expect(result.ok).toBe(true);
      expect(result.stdout.trim()).toBe(realpathSync(cwd));
    });
  });
});

/** A pre-commit hook of the user that leaves a marker file; returns the marker's path. */
function userHook(cwd: string): string {
  const marker = join(root, "hook-ran.txt");
  const hook = join(cwd, ".git", "hooks", "pre-commit");
  mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho ran > '${marker.replaceAll("\\", "/")}'\n`);
  chmodSync(hook, 0o755);
  return marker;
}

describe("what the user orders keeps the user's settings", () => {
  test("gitWrite runs the user's hook", async () => {
    const cwd = join(root, "write");
    mkdirSync(cwd, { recursive: true });
    await withQuestionEnv(join(root, "write-marker.txt"), () => {
      git(cwd, "init", "-q", "--initial-branch=main");
      const hookMarker = userHook(cwd);
      const identity = ["-c", "user.name=T", "-c", "user.email=t@example.test"];
      const answer = gitWrite(cwd, [...identity, "commit", "--allow-empty", "-qm", "c"]);
      expect(answer.exitCode).toBe(0);
      expect(existsSync(hookMarker)).toBe(true);
    });
  });

  test("gitPlan is planStart with git, so git is found where every program is found", () => {
    const args = ["status", "--short"];
    expect(gitPlan(args, process.env, { cwd: root })).toEqual(planStart("git", args, process.env, { cwd: root }));
  });
});

// The sweep's filters are shell scripts git runs through its own shell, so this works on Windows too.
describe("the backlog sweep keeps the project's filters", () => {
  test("a CRLF file whose time changed gives no commit, and a real edit is committed", async () => {
    const cwd = join(root, "sweep");
    mkdirSync(cwd, { recursive: true });
    // A CRLF filter like the one a checkout with core.autocrlf=true stores, named in the GLOBAL
    // attributes file: the clean conversion strips the carriage return, so the raw worktree bytes
    // differ from the stored blob, and only a status that keeps the global attributes reads the
    // file as clean.
    const clean = join(bin, "sweep-clean");
    const smudge = join(bin, "sweep-smudge");
    writeFileSync(clean, "#!/bin/sh\nsed 's/\\r$//'\n");
    writeFileSync(smudge, "#!/bin/sh\nsed 's/$/\\r/'\n");
    chmodSync(clean, 0o755);
    chmodSync(smudge, 0o755);
    await withQuestionEnv(join(root, "sweep-marker.txt"), async () => {
      git(cwd, "init", "-q", "--initial-branch=main");
      git(cwd, "config", "user.email", "t@example.test");
      git(cwd, "config", "user.name", "T");
      git(cwd, "config", "filter.sweep.clean", clean.replaceAll("\\", "/"));
      git(cwd, "config", "filter.sweep.smudge", smudge.replaceAll("\\", "/"));
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "attributes"), "backlog/** filter=sweep\n");
      mkdirSync(join(cwd, "backlog"), { recursive: true });
      writeFileSync(join(cwd, "backlog", "task.md"), "task\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "c");
      // A checkout leaves the CRLF bytes: the same content after the clean conversion.
      rmSync(join(cwd, "backlog", "task.md"));
      git(cwd, "checkout", "--", "backlog/task.md");
      expect(readFileSync(join(cwd, "backlog", "task.md"), "utf8")).toBe("task\r\n");
      Bun.sleepSync(1100);
      const now = new Date();
      utimesSync(join(cwd, "backlog", "task.md"), now, now);
      const hookMarker = userHook(cwd);
      const spawn = bunGitSpawn(cwd);
      const afterTouch = await commitBacklogIfDirty(spawn, "sweep", ["backlog/"]);
      expect(afterTouch.committed).toBe(false);
      writeFileSync(join(cwd, "backlog", "task.md"), "task edited\r\n");
      const afterEdit = await commitBacklogIfDirty(spawn, "sweep", ["backlog/"]);
      expect(afterEdit.committed).toBe(true);
      expect(afterEdit.files).toEqual(["backlog/task.md"]);
      // The commit is the user's: their hook ran, and their filter stored the text.
      expect(existsSync(hookMarker)).toBe(true);
      expect(git(cwd, "cat-file", "blob", "HEAD:backlog/task.md")).toBe("task edited\n");
    });
  });
});
