/**
 * The MEASURED answer shapes of the git questions the OCTX-970 judgement relies on, pinned so a git
 * behaviour change (or a parser written against the docs rather than the bytes) is caught:
 *
 * - `git status --porcelain=v1 -z --branch --ignored=matching` answers the `## <branch>` header
 *   FIRST even when nothing is ignored, and its path records are REPOSITORY-TOP-relative even when
 *   asked from a nested bundle — the caller translates them back with `git rev-parse --show-prefix`.
 * - `git check-ignore -v -n -z --stdin` answers ONE four-field record per asked path: a path some
 *   rule ignores is `source <NUL> line <NUL> pattern <NUL> path`, any other path (tracked, missing,
 *   unignored) is three EMPTY fields and the path. The one-record-per-path shape is what tells a
 *   lost answer from the real answer "nothing is ignored".
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REAL_GIT = Bun.which("git") as string;
const BASE = mkdtempSync(join(tmpdir(), "octx970-shapes-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });
const ENV = { ...process.env, HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function gitRun(root: string, args: readonly string[], input?: string): { code: number; out: string; err: string } {
  const proc = spawnSync(REAL_GIT, args, {
    cwd: root,
    encoding: "utf8",
    env: ENV,
    ...(input === undefined ? {} : { input }),
  });
  return { code: proc.status ?? -1, out: proc.stdout, err: proc.stderr };
}

describe("the measured shapes of the judged questions", () => {
  test("the status header comes first, and its records are top-relative from a nested bundle", () => {
    const root = join(BASE, "repo");
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    writeFileSync(join(root, "docs/.gitignore"), "secret.md\n");
    writeFileSync(join(root, "docs/reference/secret.md"), "# Secret\n");
    writeFileSync(join(root, ".gitignore"), "outside/\n");
    writeFileSync(join(root, "outside/secret.md"), "x\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);

    // Nothing is ignored anywhere: the header alone is the answer.
    const clean = gitRun(root, ["status", "--porcelain=v1", "-z", "--branch", "--ignored=matching", "--", "docs"]);
    expect(clean.code).toBe(0);
    expect(clean.out.split("\0")[0]).toMatch(/^## /);

    // From a nested bundle the record is repository-top-relative, and the `-- .` scope keeps
    // ignored paths OUTSIDE the bundle out of the answer.
    const docs = join(root, "docs");
    const nested = gitRun(docs, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignored=matching",
      "--",
      ".",
    ]);
    expect(nested.code).toBe(0);
    expect(nested.out).toContain("!! docs/reference/secret.md\0");
    expect(nested.out).not.toContain("outside/");
    expect(gitRun(docs, ["rev-parse", "--show-prefix"]).out).toBe("docs/\n");
  });

  test("check-ignore -v -n -z --stdin answers one four-field record per path", () => {
    const root = join(BASE, "ci");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "secret.md\n");
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    writeFileSync(join(root, "docs/secret.md"), "# Secret\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);

    const mixed = gitRun(
      root,
      ["check-ignore", "-v", "-n", "-z", "--stdin"],
      "docs/secret.md\0docs/index.md\0docs/missing.md\0",
    );
    expect(mixed.code).toBe(0); // at least one path matched
    const fields = mixed.out.split("\0").slice(0, -1); // one trailing NUL
    expect(fields).toEqual([
      ".gitignore",
      "1",
      "secret.md",
      "docs/secret.md", // ignored: the rule's source, line, pattern, then the path
      "",
      "",
      "",
      "docs/index.md", // tracked: three empty fields, then the path
      "",
      "",
      "",
      "docs/missing.md", // missing: the same non-match record
    ]);

    // Nothing matches: exit 1 is the REAL answer "nothing is ignored", and every path still answers.
    const none = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--stdin"], "docs/index.md\0docs/missing.md\0");
    expect(none.code).toBe(1);
    expect(none.out).toBe("\0\0\0docs/index.md\0\0\0\0docs/missing.md\0");

    // `-z` is only accepted with `--stdin`; a single path is fed through stdin too.
    const byArgument = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--", "docs/secret.md"]);
    expect(byArgument.code).not.toBe(0);
  });

  test("the temp base is removed", () => {
    rmSync(BASE, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});
