/**
 * OCTX-970 part 2: the ONE shared question environment (`adapters/git.ts`'s `gitQuestionEnv`) and
 * the advisory fallbacks every read-only git question runs under.
 *
 * - `GIT_OPTIONAL_LOCKS=0`: with a STALE index (a tracked file whose time changed but not its
 *   bytes), `check` and `migrate --dry-run` must leave `.git/index` byte-identical — a status
 *   question must not refresh (rewrite) the index, which is also what keeps it from stealing a
 *   concurrent `git commit`'s lock. A stand-in git records the environment every invocation gets.
 * - `LC_MESSAGES=C`: git translates its messages, and no decision may depend on a translated
 *   wording. With `LANG=de_DE.UTF-8` and a stand-in that answers the German "Kein Git-Repository"
 *   unless the messages are pinned, `check`, `agents` and `init --allow-no-git --agents` still
 *   answer as before.
 * - Refused ownership ("detected dubious ownership", exit 128) keeps the pre-OCTX-970 unfiltered
 *   scan and exit 0 for `check` and `agents`, through the whole command and the real exit code.
 * - `check` asks the ignored-files question ONCE per run (a fresh per-run memo), never carried
 *   across runs.
 *
 * The git wrappers are shell scripts, so none of these can run on Windows.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck } from "../src/commands/check";
import { capture, gitRun, supportOkf03 } from "./helpers";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const REAL_GIT = Bun.which("git") as string;
const BASE = mkdtempSync(join(tmpdir(), "octx970-env-"));
const HOME = join(BASE, "home");
mkdirSync(HOME, { recursive: true });

afterAll(() => {
  rmSync(BASE, { recursive: true, force: true });
});

const setupEnv: Record<string, string | undefined> = {
  ...process.env,
  HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const shQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

function write(base: string, rel: string, content: string): void {
  const path = join(base, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function freshRoot(slug: string): string {
  const root = join(BASE, slug);
  mkdirSync(root, { recursive: true });
  return root;
}

function initRepo(root: string): void {
  gitRun(root, ["init", "-q"]);
  gitRun(root, ["config", "user.email", "t@example.test"]);
  gitRun(root, ["config", "user.name", "T"]);
}

function commitAll(root: string): void {
  gitRun(root, ["add", "-A"]);
  gitRun(root, ["commit", "-qm", "c"]);
}

/** A stand-in `git` directory on PATH, from the given shell body. */
function makeBin(name: string, body: string): string {
  const bin = join(BASE, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), body);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}

/** Run the real CLI in `root` as a subprocess, with the given extra environment. */
async function runCli(
  root: string,
  args: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: root,
    env: { ...setupEnv, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const REF = (title: string, body: string) =>
  `---\ntype: Reference\ntitle: ${title}\nsummary: A ref.\n---\n\n# ${title}\n\n${body}\n`;

const CONSTITUTION = `---
type: Constitution
title: Project constitution
summary: The principles this project holds.
version: 1.2.0
---

# Project constitution

## Principles

### P1. Deterministic output

Lore MUST produce identical output for identical input.
`;

/** A checked-in bundle: `check` passes with exit 0; `ignored` adds a gitignored valid draft. */
function makeCheckRepo(root: string, ignored = false): void {
  write(root, ".opum/context/config.toml", 'root = "docs"\n');
  write(root, "docs/index.md", "# Docs\n");
  write(root, "docs/reference/page.md", REF("Page", "Body."));
  if (ignored) {
    write(root, "docs/.gitignore", "draft.md\n");
    write(root, "docs/draft.md", "# Draft\n");
  }
  initRepo(root);
  commitAll(root);
}

describe.skipIf(process.platform === "win32")(
  "the shared question environment (GIT_OPTIONAL_LOCKS=0, LC_MESSAGES=C)",
  () => {
    test("check leaves a stale index byte-identical, and every git call got the shared environment", async () => {
      const bin = makeBin(
        "env-bin",
        `#!/bin/sh
printf '%s\\n' "GIT_OPTIONAL_LOCKS=\${GIT_OPTIONAL_LOCKS-unset} LC_ALL=\${LC_ALL-unset} LC_MESSAGES=\${LC_MESSAGES-unset} args=$*" >> "$OCTX970_ENV_RECORD"
exec ${shQuote(REAL_GIT)} "$@"
`,
      );
      const root = freshRoot("locks-check");
      makeCheckRepo(root);
      // A stale index: the tracked file's time changed but its bytes did not, so a status question
      // WITHOUT GIT_OPTIONAL_LOCKS=0 would refresh — and rewrite — `.git/index`.
      utimesSync(
        join(root, "docs", "reference", "page.md"),
        new Date(Date.now() + 30_000),
        new Date(Date.now() + 30_000),
      );
      const indexBefore = readFileSync(join(root, ".git", "index"));
      const record = join(BASE, "env-record-check");
      writeFileSync(record, "");
      const result = await runCli(root, ["check", "--json"], {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        OCTX970_ENV_RECORD: record,
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      // The index kept its bytes: no question refreshed it (the diff's forced refresh is pointed
      // at a private copy, and the status questions take no optional lock).
      expect(readFileSync(join(root, ".git", "index")).equals(indexBefore)).toBe(true);
      // Every git invocation this run made got the shared environment.
      const lines = readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toMatch(/^GIT_OPTIONAL_LOCKS=0 LC_ALL=unset LC_MESSAGES=C args=/);
    });

    test("migrate --dry-run leaves a stale index byte-identical, and every git call got the shared environment", async () => {
      const bin = makeBin(
        "env-bin-migrate",
        `#!/bin/sh
printf '%s\\n' "GIT_OPTIONAL_LOCKS=\${GIT_OPTIONAL_LOCKS-unset} LC_ALL=\${LC_ALL-unset} LC_MESSAGES=\${LC_MESSAGES-unset}" >> "$OCTX970_ENV_RECORD"
exec ${shQuote(REAL_GIT)} "$@"
`,
      );
      const root = freshRoot("locks-migrate");
      write(root, ".lore/config.toml", 'root = "docs"\n');
      write(root, ".lore/schemas/story.schema.json", "{}\n");
      write(root, "docs/index.md", "# Docs\n");
      write(root, "docs/a.md", "---\n# yaml-language-server: $schema=../.lore/schemas/story.schema.json\n---\n");
      initRepo(root);
      commitAll(root);
      utimesSync(join(root, "docs", "a.md"), new Date(Date.now() + 30_000), new Date(Date.now() + 30_000));
      const indexBefore = readFileSync(join(root, ".git", "index"));
      const record = join(BASE, "env-record-migrate");
      writeFileSync(record, "");
      const result = await runCli(root, ["migrate", "--dry-run", "--json"], {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        OCTX970_ENV_RECORD: record,
      });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(readFileSync(join(root, ".git", "index")).equals(indexBefore)).toBe(true);
      const lines = readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toBe("GIT_OPTIONAL_LOCKS=0 LC_ALL=unset LC_MESSAGES=C");
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "a refused-ownership checkout keeps the unfiltered scan and exit 0",
  () => {
    /** A git that refuses EVERY question with the real exit-128 dubious-ownership answer. */
    const bin = makeBin(
      "owner-bin",
      `#!/bin/sh
echo "fatal: detected dubious ownership in repository at '/x'" >&2
exit 128
`,
    );

    test("check scans unfiltered and exits 0 through the whole command", async () => {
      const root = freshRoot("owner-check");
      makeCheckRepo(root, true);
      const result = await runCli(root, ["check"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
      expect(result.code).toBe(0);
      // The ignored draft was scanned: three files, not two.
      expect(result.stdout).toContain("3 files");
      // The advisory lock says once that it could not resolve the common dir.
      expect(result.stderr).toContain("running unlocked");
    });

    test("agents renders the ignored constitution (unfiltered) and exits 0", async () => {
      const root = freshRoot("owner-agents");
      write(root, ".opum/context/config.toml", 'root = "docs"\n');
      write(root, "docs/index.md", "# Docs\n");
      write(root, "docs/.gitignore", "constitution.md\n");
      write(root, "docs/constitution.md", CONSTITUTION);
      initRepo(root);
      commitAll(root);
      const result = await runCli(root, ["agents"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
      expect(result.code).toBe(0);
      expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("P1. Deterministic output");
    });
  },
);

describe.skipIf(process.platform === "win32")("no decision depends on a translated message (LC_MESSAGES=C)", () => {
  /** A git that answers the German no-repository message unless LC_MESSAGES=C pins the English wording. */
  const bin = makeBin(
    "de-bin",
    `#!/bin/sh
if [ -z "$LC_ALL" ] && [ "$LC_MESSAGES" = "C" ]; then
  echo "fatal: not a git repository (or any of the parent directories): .git" >&2
else
  echo "fatal: Kein Git-Repository (oder irgendein Elternverzeichnis): .git" >&2
fi
exit 128
`,
  );
  const deEnv = { PATH: `${bin}:${process.env.PATH ?? ""}`, LANG: "de_DE.UTF-8" };

  test("check outside a repository still scans unfiltered and exits 0", async () => {
    const root = freshRoot("de-check");
    write(root, "docs/index.md", "# Docs\n");
    const result = await runCli(root, ["check"], deEnv);
    expect(result.code).toBe(0);
  });

  test("agents outside a repository still writes the bridge and exits 0", async () => {
    const root = freshRoot("de-agents");
    write(root, "docs/index.md", "# Docs\n");
    write(root, "docs/constitution.md", CONSTITUTION);
    const result = await runCli(root, ["agents"], deEnv);
    expect(result.code).toBe(0);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("P1. Deterministic output");
  });

  test("init --allow-no-git --agents still scaffolds and exits 0", async () => {
    const root = freshRoot("de-init");
    const result = await runCli(root, ["init", "--allow-no-git", "--agents", "--no-tracker"], deEnv);
    expect(result.code).toBe(0);
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("lore:agents");
  });
});

describe.skipIf(process.platform === "win32")(
  "one ignored-files answer per check run, never carried across runs",
  () => {
    test("two asks inside one run share one answer, and the next run asks again", async () => {
      const bin = makeBin(
        "count-bin",
        `#!/bin/sh
case "$*" in
  *"--ignored=matching"*) printf 'x\\n' >> "$OCTX970_COUNT";;
esac
exec ${shQuote(REAL_GIT)} "$@"
`,
      );
      const restore = supportOkf03();
      try {
        const root = freshRoot("cache");
        // An OKF 0.3 bundle: `check` asks the ignored-files question for the walk AND for the 0.3
        // directory pass of the same root.
        write(root, ".opum/context/config.toml", 'root = "docs"\n');
        write(root, "docs/index.md", '---\nokf_version: "0.3"\n---\n# Docs\n');
        write(root, "docs/reference/page.md", REF("Page", "Body."));
        initRepo(root);
        commitAll(root);
        const count = join(BASE, "cache-count");
        writeFileSync(count, "");
        const withPath = async (work: () => Promise<unknown>): Promise<void> => {
          const original = process.env.PATH;
          const originalCount = process.env.OCTX970_COUNT;
          process.env.PATH = `${bin}:${original ?? ""}`;
          process.env.OCTX970_COUNT = count;
          try {
            await work();
          } finally {
            process.env.PATH = original;
            if (originalCount === undefined) delete process.env.OCTX970_COUNT;
            else process.env.OCTX970_COUNT = originalCount;
          }
        };
        const counted = (): number =>
          readFileSync(count, "utf8")
            .split("\n")
            .filter((line) => line !== "").length;

        await withPath(async () => {
          const first = await runCheck({
            root,
            output: { mode: "json", color: false },
            args: [],
            stdout: capture(),
            stderr: capture(),
          });
          expect(await first).toBe(0);
        });
        // expandRoot + collectBundleDirectories asked the same root: ONE answer serves the run.
        expect(counted()).toBe(1);

        await withPath(async () => {
          const second = await runCheck({
            root,
            output: { mode: "json", color: false },
            args: [],
            stdout: capture(),
            stderr: capture(),
          });
          expect(await second).toBe(0);
        });
        // The next run asks again: the memo is per run, never carried across a write.
        expect(counted()).toBe(2);
      } finally {
        restore();
      }
    });
  },
);
