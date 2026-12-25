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
 * - A path whose LAST matching rule is a negation prints that `!` rule as a non-empty record, and
 *   such a path is NOT ignored (git's own doc): callers must read the PATTERN field and skip a
 *   `!`-prefixed one, never read "a non-empty source" as "ignored" (OCTX-970 part 2). A pattern
 *   that begins with a literal `\!` is not a negation.
 * - `git status --porcelain=v1 -z --branch --no-ahead-behind --untracked-files=all -- <paths>`
 *   prints the `## <branch>` header FIRST even when the tree is clean, so the empty-answer judge
 *   has a header to require; `--ignore-submodules=all --no-renames --no-ahead-behind` do not change
 *   the `!! ` records of the ignored-files question (measured against a submodule fixture).
 * - git translates its messages (LANG=de_DE.UTF-8: "Kein Git-Repository"), so every question whose
 *   stderr is compared must ask for English messages.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitQuestionEnv } from "../src/adapters/git";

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

  test("a last-match negation rule is reported as a non-empty record, and a literal \\! is not a negation", () => {
    const root = join(BASE, "neg");
    mkdirSync(join(root, "docs"), { recursive: true });
    // `*.md` ignores the OLD path; the negation re-includes only the NEW one, so after a rename
    // the new path's LAST match is the `!` rule while the old path is genuinely ignored.
    writeFileSync(join(root, ".gitignore"), "*.md\n!.opum/context/private.md\n");
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);

    const asked = gitRun(
      root,
      ["check-ignore", "-v", "-n", "-z", "--stdin"],
      ".lore/private.md\0.opum/context/private.md\0",
    );
    expect(asked.code).toBe(0); // the OLD path is ignored, so at least one asked path matched
    const fields = asked.out.split("\0").slice(0, -1);
    // The new path's last match is the negation: a non-empty record whose PATTERN field starts
    // with "!" — the path is NOT ignored, whatever the non-empty source says.
    expect(fields).toEqual([
      ".gitignore",
      "1",
      "*.md",
      ".lore/private.md",
      ".gitignore",
      "2",
      "!.opum/context/private.md",
      ".opum/context/private.md",
    ]);

    // Only a negation matches: the exit code STILL says "matched" (0) even though the path is NOT
    // ignored — exactly the trap: reading a non-empty source (or the exit code) as "ignored" is
    // wrong; only the PATTERN field tells the two apart.
    const negated = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--stdin"], ".opum/context/private.md\0");
    expect(negated.code).toBe(0);
    expect(negated.out).toBe(".gitignore\0" + "2\0" + "!.opum/context/private.md\0" + ".opum/context/private.md\0");

    // A literal `\!` pattern is NOT a negation: it matches a file literally named `!secret.md`,
    // whose pattern field starts with `\` — and the path IS ignored.
    writeFileSync(join(root, ".gitignore"), "\\!secret.md\n");
    writeFileSync(join(root, "docs/!secret.md"), "# Secret\n");
    const literal = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--stdin"], "docs/!secret.md\0");
    expect(literal.code).toBe(0);
    expect(literal.out).toBe(".gitignore\0" + "1\0" + "\\!secret.md\0" + "docs/!secret.md\0");
    // And `git status --ignored=matching` agrees it is excluded.
    const status = gitRun(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignored=matching",
      "--",
      ".",
    ]);
    expect(status.code).toBe(0);
    expect(status.out).toContain("!! docs/!secret.md\0");
  });

  test("the dot-star re-inclusion chain: the reported rule is the one that DECIDES, and `!.opum/**` decides 'not ignored'", () => {
    const root = join(BASE, "dotstar");
    mkdirSync(join(root, ".lore", "stories"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), ".*\n!.opum/\n!.opum/**\n!.lore/**\n");
    writeFileSync(join(root, ".lore/stories/one.md"), "x\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    const probe = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--stdin"], ".lore/stories/one.md\0.opum/context/\0");
    expect(probe.code).toBe(0);
    // `.opum/context/` is NOT ignored: `!.opum/` re-includes the directory, so the `!` rule is
    // the deciding match and the report shows it — the false refusal the part-2 fix removes.
    // `.lore/stories/one.md` IS ignored: without `!.lore/` the parent stays excluded (git's rule
    // that a negation cannot re-include through an excluded directory), so the deciding match is
    // the positive `.*` — and skipping `!` patterns must not un-ignore it.
    const records = probe.out.split("\0").slice(0, -1);
    expect(records).toEqual([
      ".gitignore",
      "1",
      ".*",
      ".lore/stories/one.md",
      ".gitignore",
      "3",
      "!.opum/**",
      ".opum/context/",
    ]);
    // With `!.lore/` added, the directory itself is re-included and the `!` rule decides.
    writeFileSync(join(root, ".gitignore"), ".*\n!.opum/\n!.opum/**\n!.lore/\n!.lore/**\n");
    const reIncluded = gitRun(root, ["check-ignore", "-v", "-n", "-z", "--stdin"], ".lore/stories/one.md\0");
    expect(reIncluded.code).toBe(0);
    expect(reIncluded.out).toBe(".gitignore\0" + "5\0" + "!.lore/**\0" + ".lore/stories/one.md\0");
  });

  test("the status-with-paths question prints the branch header first, and the flagged ignored question keeps its records", () => {
    const root = join(BASE, "status-branch");
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(join(root, "vendor"), { recursive: true });
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    writeFileSync(join(root, "docs/x.md"), "# X\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);

    // Clean: the header alone is the answer, even scoped to pathspecs.
    const clean = gitRun(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=all",
      "--",
      "docs",
      "CLAUDE.md",
    ]);
    expect(clean.code).toBe(0);
    expect(clean.out.split("\0").filter((r) => r !== "")[0]).toMatch(/^## /);

    // Dirty: the header comes FIRST, then the entry.
    writeFileSync(join(root, "docs/x.md"), "# X2\n");
    const dirty = gitRun(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=all",
      "--",
      "docs",
      "CLAUDE.md",
    ]);
    expect(dirty.code).toBe(0);
    expect(dirty.out).toMatch(/^## [^\0]*\0 M docs\/x\.md\0$/);

    // The ignored-files question: the three flags change nothing about the `!! ` records.
    writeFileSync(join(root, ".gitignore"), "vendor/\n");
    const plain = gitRun(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignored=matching",
      "--",
      ".",
    ]);
    const flagged = gitRun(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--branch",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=all",
      "--no-renames",
      "--no-ahead-behind",
      "--",
      ".",
    ]);
    expect(plain.code).toBe(0);
    expect(flagged.out).toBe(plain.out);
    expect(plain.out).toContain("!! vendor/\0");
  });

  test("the flagged ignored question keeps its records beside a submodule, and a broken submodule is ignored away", () => {
    const root = join(BASE, "submodule");
    const sub = join(BASE, "sub");
    mkdirSync(join(sub, "docs"), { recursive: true });
    writeFileSync(join(sub, "README.md"), "# Sub\n");
    expect(gitRun(sub, ["init", "-q"]).code).toBe(0);
    gitRun(sub, ["config", "user.email", "t@example.test"]);
    gitRun(sub, ["config", "user.name", "T"]);
    gitRun(sub, ["add", "-A"]);
    gitRun(sub, ["commit", "-qm", "c"]);

    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    // The ignored entries to compare live beside the submodule, not under it: `git submodule add`
    // refuses a path an ignore rule would hide, so the submodule itself is TRACKED here.
    mkdirSync(join(root, "cache"), { recursive: true });
    writeFileSync(join(root, "cache", "keep.txt"), "x\n");
    writeFileSync(join(root, ".gitignore"), "cache/\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);
    expect(gitRun(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "docs/vendor"]).code).toBe(
      0,
    );
    gitRun(root, ["commit", "-qm", "submodule"]);

    const ask = (extra: readonly string[]): { code: number; out: string; err: string } =>
      gitRun(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
        "--ignored=matching",
        ...extra,
        "--",
        ".",
      ]);

    const plain = ask([]);
    const flagged = ask(["--ignore-submodules=all", "--no-renames", "--no-ahead-behind"]);
    expect(plain.code).toBe(0);
    expect(flagged.code).toBe(0);
    // The ignored entries are the same with the flags; the submodule itself is tracked, not ignored.
    const ignoredOf = (out: string): string[] =>
      out
        .split("\0")
        .filter((record) => record.startsWith("!! "))
        .map((record) => record.slice(3));
    expect(ignoredOf(flagged.out)).toEqual(ignoredOf(plain.out));
    expect(ignoredOf(plain.out)).toContain("cache/");

    // Break the submodule's checkout (its gitdir pointer dangles): the PLAIN question now fails
    // (exit 128, "gitfile does not point to a valid repository") while the flagged question still
    // answers the same ignored entries — the reason `check`'s ignored-files question carries
    // `--ignore-submodules=all`.
    rmSync(join(root, "docs", "vendor"), { recursive: true, force: true });
    gitRun(root, ["checkout", "-q", "--", "docs/vendor"]);
    writeFileSync(join(root, "docs", "vendor", ".git"), "gitdir: /no/such/gitdir\n");
    const brokenPlain = ask([]);
    const brokenFlagged = ask(["--ignore-submodules=all", "--no-renames", "--no-ahead-behind"]);
    expect(brokenPlain.code).not.toBe(0);
    expect(brokenFlagged.code).toBe(0);
    expect(ignoredOf(brokenFlagged.out)).toContain("cache/");
  });

  test("GIT_OPTIONAL_LOCKS=0 keeps the index bytes under a stale index — and the forced-refresh diff still does not", () => {
    const root = join(BASE, "locks");
    mkdirSync(join(root, "docs", "reference"), { recursive: true });
    mkdirSync(join(root, ".opum", "context"), { recursive: true });
    writeFileSync(join(root, ".opum/context/config.toml"), 'root = "docs"\n');
    writeFileSync(join(root, "docs/index.md"), "# Docs\n");
    writeFileSync(join(root, "docs/reference/page.md"), "# Page\n");
    expect(gitRun(root, ["init", "-q"]).code).toBe(0);
    gitRun(root, ["config", "user.email", "t@example.test"]);
    gitRun(root, ["config", "user.name", "T"]);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-qm", "c"]);
    const indexBytes = (): string => readFileSync(join(root, ".git", "index"), "latin1");
    // `touch` semantics: the file's time changed, the bytes did not. Each call uses a DISTINCT
    // time, so no probe can inherit a matching stat from an earlier one.
    let ago = 2;
    const stale = (): void => {
      const t = new Date((Math.trunc(Date.now() / 1000) - ago) * 1000);
      ago += 2;
      utimesSync(join(root, "docs", "reference", "page.md"), t, t);
    };
    const lockedProbe = (args: readonly string[]): boolean => {
      stale();
      const before = indexBytes();
      const proc = spawnSync(REAL_GIT, args, { cwd: root, encoding: "utf8", env: { ...ENV, GIT_OPTIONAL_LOCKS: "0" } });
      expect(proc.status).toBe(0);
      return indexBytes() !== before;
    };

    expect(lockedProbe(["status"])).toBe(false);
    expect(lockedProbe(["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--no-renames", "-z"])).toBe(
      false,
    );
    expect(
      lockedProbe([
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=all",
        "--no-renames",
        "--no-ahead-behind",
        "--",
        ".",
      ]),
    ).toBe(false);
    expect(
      lockedProbe([
        "status",
        "--porcelain=v1",
        "-z",
        "--branch",
        "--no-ahead-behind",
        "--untracked-files=all",
        "--",
        "docs",
        "CLAUDE.md",
      ]),
    ).toBe(false);

    // Control: a PLAIN status on a stale index rewrites it — which is exactly what the shared
    // environment prevents.
    stale();
    const plainBefore = indexBytes();
    expect(gitRun(root, ["status"]).code).toBe(0);
    expect(indexBytes() !== plainBefore).toBe(true);

    // The one exception, measured: `git -c diff.autoRefreshIndex=true diff` performs its forced
    // refresh by REWRITING the index even under GIT_OPTIONAL_LOCKS=0 — which is why the tree-hash
    // question points that refresh at a PRIVATE copy of the index (octx970-git-env.test.ts pins
    // the whole `check` run keeping the bytes).
    expect(
      lockedProbe([
        "-c",
        "diff.autoRefreshIndex=true",
        "diff",
        "HEAD",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--exit-code",
      ]),
    ).toBe(true);
  });

  test("the question environment pins the English wording decisions are compared against", () => {
    // git translates its messages (a German-locale build answers "Kein Git-Repository" for "not a
    // git repository"), so every question whose stderr is compared must ask for English. The
    // translated half is exercised through the stand-in in octx970-git-env.test.ts, which does not
    // depend on the host's installed translations; this pins the C-locale half with real git.
    const missing = join(BASE, "no-repo");
    mkdirSync(missing, { recursive: true });
    const english = spawnSync(REAL_GIT, ["status"], {
      cwd: missing,
      encoding: "utf8",
      env: gitQuestionEnv({ ...ENV, LANG: "de_DE.UTF-8", LANGUAGE: "de" }),
    });
    expect(english.status).toBe(128);
    expect(english.stderr).toMatch(/not a git repository/i);
  });

  test("the temp base is removed", () => {
    rmSync(BASE, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});
