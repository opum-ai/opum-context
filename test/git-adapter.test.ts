/**
 * git-adapter.test.ts — the real, `git log`-shelling {@link GitAdapter} (LORE-26, `core/log.ts`).
 *
 * Drives `realGitAdapter`/`resolveHeadSha` against a real temp git repository (no fake — this IS
 * the seam), then feeds the resulting `GitCommit[]` through the already-tested pure `generateLog`
 * (LORE-47) to prove the two compose end to end.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as childAnswerModule from "../src/adapters/child-answer";
import { gitTrackedState, realGitAdapter, resolveHeadCommitDate, resolveHeadSha } from "../src/adapters/git";
import { type GitCommit, generateLog } from "../src/core/log";
import { LoreError } from "../src/errors";
import { expectError, gitRun as run } from "./helpers";

const REAL_GIT = Bun.which("git");
const GIT_ADAPTER_URL = new URL("../src/adapters/git.ts", import.meta.url).href;

function freshRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "lore-git-log-"));
  run(root, ["init", "-q"]);
  run(root, ["config", "user.name", "lore test"]);
  run(root, ["config", "user.email", "lore-test@example.com"]);
  return root;
}

function commit(root: string, path: string, contents: string, message: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), contents);
  run(root, ["add", "--", path]);
  run(root, ["commit", "-q", "-m", message]);
}

describe("resolveHeadSha", () => {
  test("returns null in a fresh repo with no commits", () => {
    const root = freshRepo();
    try {
      expect(resolveHeadSha(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns the current HEAD sha once a commit exists", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/index.md", "hello\n", "first");
      const sha = resolveHeadSha(root);
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regression: throws (does NOT return null) when the directory is not a git repository at all", () => {
    // `git rev-parse HEAD` also exits non-zero for "not a git repository" — that must not collapse
    // to the same null as "a real, merely empty repository" (the case above), or sync would
    // silently emit an empty log.md instead of failing loud for a genuinely broken/missing repo.
    const dir = mkdtempSync(join(tmpdir(), "lore-not-a-repo-"));
    try {
      expect(() => resolveHeadSha(dir)).toThrow(LoreError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression: LORE-170 — throws (does NOT return null) when .git/HEAD is corrupted inside an otherwise-valid .git directory", () => {
    // Corrupt `HEAD` with a syntactically invalid ref name (`..` is disallowed by
    // git-check-ref-format) — this is the exact fingerprint the previous `git rev-parse --git-dir`
    // disambiguator could not tell apart from a genuine unborn branch: `--git-dir` still succeeds
    // (the `.git` directory itself is entirely intact and readable) even though `HEAD` cannot
    // resolve, so the old check misclassified this corruption as "real repo, no commits yet" and
    // returned null instead of failing loud, contradicting this function's own documented contract.
    const root = freshRepo();
    try {
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/..bad..name\n");
      expect(() => resolveHeadSha(root)).toThrow(LoreError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveHeadCommitDate", () => {
  test("returns null in a fresh repo with no commits", () => {
    const root = freshRepo();
    try {
      expect(resolveHeadCommitDate(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns HEAD's recorded committer calendar date", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/index.md", "hello\n", "first");
      const expected = Bun.spawnSync(["git", "show", "-s", "--format=%cI", "HEAD"], {
        cwd: root,
        stdout: "pipe",
      })
        .stdout.toString("utf8")
        .slice(0, 10);
      expect(resolveHeadCommitDate(root)).toBe(expected);
      expect(expected).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("realGitAdapter — history()", () => {
  test("parses hash/timestamp/subject/files for a single commit", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "add a");
      const sha = resolveHeadSha(root) as string;
      const commits = realGitAdapter(root).history({ to: sha });
      expect(commits).toHaveLength(1);
      const c = commits[0];
      expect(c?.hash).toBe(sha);
      expect(c?.subject).toBe("add a");
      expect(c?.files).toEqual(["docs/a.md"]);
      // committer date is a real ISO-8601 string with an explicit offset (log.ts's contract) — git's
      // `%cI` renders UTC as a bare "Z" (the common case on a UTC-configured CI runner) rather than
      // "+00:00", and both are valid per log.ts's own ISO_OFFSET pattern.
      expect(c?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parses multiple commits, each touching multiple files, oldest and newest included", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "add a");
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs", "b.md"), "b\n");
      writeFileSync(join(root, "docs", "c.md"), "c\n");
      run(root, ["add", "."]);
      run(root, ["commit", "-q", "-m", "add b and c"]);
      const sha = resolveHeadSha(root) as string;

      const commits = realGitAdapter(root).history({ to: sha });
      expect(commits).toHaveLength(2);
      const subjects = commits.map((c) => c.subject).sort();
      expect(subjects).toEqual(["add a", "add b and c"]);
      const second = commits.find((c) => c.subject === "add b and c");
      expect([...(second?.files ?? [])].sort()).toEqual(["docs/b.md", "docs/c.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a `from` bound excludes commits at or before it (exclusive lower bound)", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const firstSha = resolveHeadSha(root) as string;
      commit(root, "docs/b.md", "b\n", "second");
      const secondSha = resolveHeadSha(root) as string;

      const commits = realGitAdapter(root).history({ from: firstSha, to: secondSha });
      expect(commits).toHaveLength(1);
      expect(commits[0]?.subject).toBe("second");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regression: a bundle nested below the git repository's own top level still reports bundle-relative paths", () => {
    // Without --relative, `git log --name-only` always reports paths relative to the repo's TOP
    // LEVEL, never `cwd` — so a lore project whose docs/ isn't at the git top level (a bundle
    // nested inside a larger checkout) would see every file prefixed with that nesting (e.g.
    // "project/docs/a.md" instead of "docs/a.md"), which core/log.ts's `isUnderRoot` (matched
    // against the bundle-relative "docs" root) would never recognize as under the bundle.
    const top = freshRepo();
    try {
      commit(top, "project/docs/a.md", "a\n", "add nested doc");
      writeFileSync(join(top, "outside.txt"), "not part of the bundle\n");
      run(top, ["add", "outside.txt"]);
      run(top, ["commit", "-q", "-m", "add file outside the nested project"]);

      const projectRoot = join(top, "project");
      const sha = resolveHeadSha(projectRoot) as string;
      const commits = realGitAdapter(projectRoot).history({ to: sha });

      const addDoc = commits.find((c) => c.subject === "add nested doc");
      expect(addDoc?.files).toEqual(["docs/a.md"]); // relative to projectRoot, not the repo top level

      // The commit that only touched a file OUTSIDE this project's own root is pruned by the `-- docs`
      // pathspec (LORE-143) before it ever reaches this process at all — it is simply absent here,
      // not present-with-empty-files the way an unscoped `git log` plus post-filtering would report it.
      const outsideCommit = commits.find((c) => c.subject === "add file outside the nested project");
      expect(outsideCommit).toBeUndefined();
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  test("a subject containing characters near the sentinel/format boundary is not misparsed", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "fix: handle % and | and -> arrows safely");
      const sha = resolveHeadSha(root) as string;
      const commits = realGitAdapter(root).history({ to: sha });
      expect(commits).toHaveLength(1);
      expect(commits[0]?.subject).toBe("fix: handle % and | and -> arrows safely");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regression: LORE-169 — a non-ASCII file path round-trips unquoted, not as git's default C-style octal-escaped form", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/café.md", "hello\n", "add café doc");
      const sha = resolveHeadSha(root) as string;
      const commits = realGitAdapter(root).history({ to: sha });
      expect(commits).toHaveLength(1);
      // Without `-c core.quotePath=false`, git would instead emit the quoted, octal-escaped form
      // `"docs/caf\303\251.md"` (a literal double-quoted string with backslash escapes) — this
      // adapter has no unquoting logic, so that mangled string would flow straight into log.md.
      expect(commits[0]?.files).toEqual(["docs/café.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regression: LORE-169 — a commit subject containing the literal SENTINEL byte sequence fails loud instead of silently corrupting the parsed commits", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      // "\x01lore:log-entry\x01" mirrors adapters/git.ts's own SENTINEL exactly. `git commit -m`
      // takes this as a single argv entry (no shell involved), so git accepts it verbatim as the
      // commit subject. Once this subject reaches `git log`'s output, it IS the split delimiter
      // `parseHistory` looks for, so `String.prototype.split` treats it as an extra block boundary
      // splitting this one real commit into multiple malformed ones — the exact silent corruption
      // history()'s `git rev-list --count` cross-check exists to catch.
      commit(root, "docs/b.md", "b\n", "\x01lore:log-entry\x01");
      const sha = resolveHeadSha(root) as string;

      const err = expectError("drift", () => realGitAdapter(root).history({ to: sha }));
      expect(err.message).toContain("git rev-list --count");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an invalid range is a fail-loud drift LoreError", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      expect(() => realGitAdapter(root).history({ to: "not-a-real-sha" })).toThrow(LoreError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("composes with the pure generateLog (LORE-47) to produce a well-formed log.md", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/adr/0001-x.md", "x\n", "add ADR");
      const sha = resolveHeadSha(root) as string;
      const commits = realGitAdapter(root).history({ to: sha });
      const md = generateLog(commits, { root: "docs" });
      expect(md).toContain("# Change log");
      expect(md).toContain("## docs/adr");
      expect(md).toContain("add ADR");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LORE-143: the `git log` invocation is scoped with a `-- <root>` pathspec, not left to walk the whole repository", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "add a");
      const sha = resolveHeadSha(root) as string;

      const realChildAnswer = childAnswerModule.childAnswer;
      const seenArgs: string[][] = [];
      const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
        if (command === "git" && args.includes("log")) {
          seenArgs.push([command, ...args]);
        }
        return realChildAnswer(command, args, options);
      });
      try {
        realGitAdapter(root).history({ to: sha }, "docs");
      } finally {
        spy.mockRestore();
      }

      expect(seenArgs).toHaveLength(1);
      const args = seenArgs[0] ?? [];
      // A pathspec always comes after a `--` separator, restricting the walk to exactly `docs` —
      // not merely narrowing `--name-only`'s per-commit file list after the fact. `:(literal)`-quoted
      // (LORE-188) so a root containing pathspec magic is matched byte-for-byte, not reinterpreted.
      const dashIndex = args.indexOf("--");
      expect(dashIndex).toBeGreaterThan(-1);
      expect(args.slice(dashIndex + 1)).toEqual([":(literal)docs"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LORE-188: the docs-root pathspec is `:(literal)`-quoted and composes correctly with `--relative`, so docs-scoped commits are still returned and out-of-docs commits are still excluded", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "add doc");
      writeFileSync(join(root, "src.ts"), "code\n");
      run(root, ["add", "src.ts"]);
      run(root, ["commit", "-q", "-m", "add unrelated source file"]);
      const sha = resolveHeadSha(root) as string;

      const realChildAnswer = childAnswerModule.childAnswer;
      const seenArgs: string[][] = [];
      const spy = spyOn(childAnswerModule, "childAnswer").mockImplementation((command, args, options) => {
        if (command === "git" && args.includes("log")) {
          seenArgs.push([command, ...args]);
        }
        return realChildAnswer(command, args, options);
      });
      let commits: readonly GitCommit[];
      try {
        commits = realGitAdapter(root).history({ to: sha }, "docs");
      } finally {
        spy.mockRestore();
      }

      // The spawned `git log` args include the `:(literal)`-prefixed docs-root pathspec after `--`,
      // alongside the pre-existing `--relative` flag.
      expect(seenArgs).toHaveLength(1);
      const args = seenArgs[0] ?? [];
      expect(args).toContain("--relative");
      const dashIndex = args.indexOf("--");
      expect(dashIndex).toBeGreaterThan(-1);
      expect(args.slice(dashIndex + 1)).toEqual([":(literal)docs"]);

      // `:(literal)` composes correctly with `--relative`: docs-scoped commits are still returned,
      // relative to `cwd` (not the repo top level), and the out-of-docs commit is still excluded.
      expect(commits).toHaveLength(1);
      expect(commits[0]?.subject).toBe("add doc");
      expect(commits[0]?.files).toEqual(["docs/a.md"]);
      expect(commits.some((c) => c.subject === "add unrelated source file")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("LORE-143: a commit touching only files outside root is excluded from history() itself, not merely from its files", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "add doc");
      writeFileSync(join(root, "src.ts"), "code\n");
      run(root, ["add", "src.ts"]);
      run(root, ["commit", "-q", "-m", "add unrelated source file"]);
      const sha = resolveHeadSha(root) as string;

      const commits = realGitAdapter(root).history({ to: sha }, "docs");
      // Not "commits with this subject report no files" — the commit is absent from the array
      // entirely, proving the `git log` walk itself was pruned to `docs`, not post-filtered later.
      expect(commits).toHaveLength(1);
      expect(commits.some((c) => c.subject === "add unrelated source file")).toBe(false);
      expect(commits[0]?.subject).toBe("add doc");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("realGitAdapter — history() in a partial clone", () => {
  /** A repository with two commits touching `docs/`, so `git log --name-only` must read an older tree. */
  function tree0Origin(): string {
    const origin = mkdtempSync(join(tmpdir(), "lore-tree0-origin-"));
    mkdirSync(join(origin, "docs"), { recursive: true });
    run(origin, ["init", "-q", "--initial-branch=main"]);
    run(origin, ["config", "user.name", "lore test"]);
    run(origin, ["config", "user.email", "lore-test@example.com"]);
    run(origin, ["config", "uploadpack.allowFilter", "true"]);
    writeFileSync(join(origin, "docs", "story.md"), "old doc\n");
    run(origin, ["add", "-A"]);
    run(origin, ["commit", "-q", "-m", "c1"]);
    writeFileSync(join(origin, "docs", "story.md"), "new doc\n");
    run(origin, ["add", "-A"]);
    run(origin, ["commit", "-q", "-m", "c2"]);
    return origin;
  }

  /** Clone `origin` with `--filter=tree:0` over file:// — no network, no helper program. */
  function tree0Clone(origin: string, remoteName: string): string {
    const clone = mkdtempSync(join(tmpdir(), "lore-tree0-clone-"));
    const proc = Bun.spawnSync(
      ["git", "clone", "-q", "--filter=tree:0", "-o", remoteName, pathToFileURL(origin).href, clone],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      rmSync(clone, { recursive: true, force: true });
      throw new Error(`tree:0 clone failed: ${proc.stderr.toString("utf8")}`);
    }
    return clone;
  }

  test("a remote's name with other characters is not put into the printed command", () => {
    const origin = tree0Origin();
    const clone = tree0Clone(origin, "up;stream");
    try {
      let hint = "";
      try {
        realGitAdapter(clone).history({ to: "HEAD" }, "docs");
      } catch (error) {
        hint = (error as LoreError).hint ?? "";
      }
      expect(hint).toContain("--filter=blob:none origin`");
    } finally {
      rmSync(clone, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    }
  }, 30_000);

  test("the missing-history hint names the fetch that fills the folders, with the clone's own remote", () => {
    const origin = tree0Origin();
    const renamed = tree0Clone(origin, "upstream");
    const defaultName = tree0Clone(origin, "origin");
    try {
      // In a tree:0 clone the commits are local but their older trees are not, and a question
      // never fetches them: history() fails, and its hint names the fetch that fills the folders
      // — with the clone's own remote, so the command the hint prints actually works.
      let hint = "";
      try {
        realGitAdapter(renamed).history({ to: "HEAD" }, "docs");
      } catch (error) {
        hint = (error as LoreError).hint ?? "";
      }
      expect(hint).toContain("git fetch --refetch --filter=blob:none upstream");

      let originHint = "";
      try {
        realGitAdapter(defaultName).history({ to: "HEAD" }, "docs");
      } catch (error) {
        originHint = (error as LoreError).hint ?? "";
      }
      expect(originHint).toContain("git fetch --refetch --filter=blob:none origin");
    } finally {
      rmSync(origin, { recursive: true, force: true });
      rmSync(renamed, { recursive: true, force: true });
      rmSync(defaultName, { recursive: true, force: true });
    }
  }, 30_000);
});

type StandInResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly type: string | null; readonly message: string };

/**
 * Evaluate `call` (an expression over the git adapter's exports) in a child Bun process whose PATH
 * starts with a `git` stand-in running `branches` (shell) before the real git — the only way to
 * change PATH for Bun.spawnSync, which snapshots the environment at process start (OCTX-964).
 */
function runWithGitStandIn(root: string, branches: string, call: string): StandInResult {
  if (REAL_GIT === null) throw new Error("git is not on PATH");
  const dir = mkdtempSync(join(tmpdir(), "lore-git-standin-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const gitPath = join(bin, "git");
    writeFileSync(gitPath, `#!/bin/sh\n${branches}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
    chmodSync(gitPath, 0o755);
    const script = join(dir, "call.ts");
    writeFileSync(
      script,
      `import { gitTrackedState, realGitAdapter, resolveHeadCommitDate, resolveHeadSha } from ${JSON.stringify(GIT_ADAPTER_URL)};
const root = ${JSON.stringify(root)};
(async () => {
  try {
    const value = await (${call});
    console.log(JSON.stringify({ ok: true, value }));
  } catch (error) {
    const typed = error as { type?: string; message?: string };
    console.log(JSON.stringify({ ok: false, type: typed.type ?? null, message: typed.message ?? String(error) }));
  }
})();
`,
    );
    const proc = Bun.spawnSync([process.execPath, script], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`stand-in child exited ${String(proc.exitCode)}: ${proc.stderr.toString("utf8")}`);
    }
    return JSON.parse(proc.stdout.toString("utf8").trim()) as StandInResult;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Windows has no signals and cannot run the shell-script stand-in.
describe.skipIf(process.platform === "win32")("a git child killed by a signal is never an answer (OCTX-964)", () => {
  test("history(): a killed `git log` is a drift error, not an empty history", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "log" ]; then kill -INT $$; fi; done',
        'realGitAdapter(root).history({ to: "HEAD" })',
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git log` was terminated by SIGINT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("countCommits(): a killed `git rev-list --count` is a drift error, not a parsed zero", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "rev-list" ]; then kill -INT $$; fi; done',
        'realGitAdapter(root).history({ to: "HEAD" })',
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git rev-list --count` was terminated by SIGINT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveHeadSha(): a killed `git rev-parse HEAD` is a drift error, not 'no commits'", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "rev-parse" ]; then for b in "$@"; do if [ "$b" = "HEAD" ]; then kill -INT $$; fi; done; fi; done',
        "resolveHeadSha(root)",
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git rev-parse HEAD` was terminated by SIGINT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveHeadSha(): a killed `git symbolic-ref -q HEAD` is a drift error, not 'no commits'", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "rev-parse" ]; then for b in "$@"; do if [ "$b" = "HEAD" ]; then exit 128; fi; done; fi; done\nfor a in "$@"; do if [ "$a" = "symbolic-ref" ]; then kill -INT $$; fi; done',
        "resolveHeadSha(root)",
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git symbolic-ref -q HEAD` was terminated by SIGINT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveHeadCommitDate(): a killed `git show` is a drift error, not a missing date", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "show" ]; then kill -INT $$; fi; done',
        "resolveHeadCommitDate(root)",
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git show -s --format=%cI <HEAD>` was terminated by SIGINT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("gitTrackedState(): a killed `git ls-files` is a drift error, never 'untracked'", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      const result = runWithGitStandIn(
        root,
        'for a in "$@"; do if [ "$a" = "ls-files" ]; then kill -INT $$; fi; done',
        'gitTrackedState(root, "docs/a.md")',
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.type).toBe("drift");
      expect(result.message).toContain("`git ls-files --error-unmatch` was terminated by SIGINT");
      expect(result.message).not.toContain("untracked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without git or outside a repository, gitTrackedState still answers 'no-repository'", () => {
    const root = freshRepo();
    try {
      commit(root, "docs/a.md", "a\n", "first");
      expect(gitTrackedState(root, "docs/a.md")).toBe("tracked");
      writeFileSync(join(root, "docs", "b.md"), "b\n");
      expect(gitTrackedState(root, "docs/b.md")).toBe("untracked");
      const plain = mkdtempSync(join(tmpdir(), "lore-not-a-repo-"));
      try {
        expect(gitTrackedState(plain, "docs/a.md")).toBe("no-repository");
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
      // A child with a PATH holding no git at all: the spawn failure is still "no-repository".
      const empty = mkdtempSync(join(tmpdir(), "lore-no-git-bin-"));
      try {
        const script = join(empty, "call.ts");
        writeFileSync(
          script,
          `import { gitTrackedState } from ${JSON.stringify(GIT_ADAPTER_URL)};\nconsole.log(gitTrackedState(${JSON.stringify(root)}, "docs/a.md"));\n`,
        );
        const proc = Bun.spawnSync([process.execPath, script], {
          cwd: root,
          env: { ...process.env, PATH: empty },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        expect(proc.stdout.toString("utf8").trim()).toBe("no-repository");
      } finally {
        rmSync(empty, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
