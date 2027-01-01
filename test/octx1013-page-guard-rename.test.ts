import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertPagesUnchanged, renameStep } from "../src/commands/page-guard";
import { EXIT_CODES, LoreError } from "../src/errors";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx1013-page-guard-"));
  roots.push(root);
  return root;
}

const CASE_INSENSITIVE: boolean = (() => {
  const dir = mkdtempSync(join(tmpdir(), "octx1013-case-probe-"));
  try {
    writeFileSync(join(dir, "probe"), "");
    writeFileSync(join(dir, "PROBE"), "");
    return readdirSync(dir).length === 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

function placeTwin(root: string, twin: string, exact: string): void {
  const twinAbs = join(root, "docs", twin);
  mkdirSync(dirname(twinAbs), { recursive: true });
  writeFileSync(twinAbs, "hand written\n");
  if (!CASE_INSENSITIVE) writeFileSync(join(root, "docs", exact), "changed\n");
}

function refusal(root: string, exact: string): LoreError {
  try {
    assertPagesUnchanged(join(root, "docs"), new Map([[exact, undefined]]), "sync");
  } catch (caught) {
    expect(caught).toBeInstanceOf(LoreError);
    return caught as LoreError;
  }
  throw new Error("expected a refusal");
}

describe("OCTX-1013: the case-twin refusal quotes the printed git mv command", () => {
  test("an ordinary path is printed unchanged", () => {
    const step = renameStep("docs/guide/Index.md", "docs/guide/index.md");
    expect(step.command).toBe("git mv docs/guide/Index.md docs/guide/index.md");
    expect(step.text).toBe("run `git mv docs/guide/Index.md docs/guide/index.md`");
    expect(JSON.stringify(step.text).slice(1, -1)).toBe(step.text);
  });

  test("allowed punctuation is printed unchanged", () => {
    const from = "docs/@a%2Bb,c=d:e_f-g/Index.md";
    const to = "docs/@a%2Bb,c=d:e_f-g/index.md";
    const step = renameStep(from, to);
    expect(step.command).toBe(`git mv ${from} ${to}`);
  });

  test("a path that needs quoting is put in single quotes and survives JSON unchanged", () => {
    const cases = [
      ["docs/my guide/Index.md", "docs/my guide/index.md"],
      ["docs/a$(touch X)b/Index.md", "docs/a$(touch X)b/index.md"],
      ["docs/a;b/Index.md", "docs/a;b/index.md"],
    ] as const;
    for (const [from, to] of cases) {
      const step = renameStep(from, to);
      const command = `git mv '${from}' '${to}'`;
      expect(step.command).toBe(command);
      expect(step.text).toBe(`run \`${command}\``);
      expect(JSON.stringify(command).slice(1, -1)).toBe(command);
      expect(JSON.stringify(step.text).slice(1, -1)).toBe(step.text);
    }
  });

  test("a path that cannot be quoted prints no command and the rename sentence", () => {
    const unsafe = [
      "docs/it's/Index.md",
      "docs/a\u2018b/Index.md",
      "docs/a\u2019b/Index.md",
      "docs/a\u201Ab/Index.md",
      "docs/a\u201Bb/Index.md",
      'docs/a"b/Index.md',
      "docs/a\\b/Index.md",
      "docs/a`b/Index.md",
      "docs/a\nb/Index.md",
      "docs/a\tb/Index.md",
    ];
    for (const from of unsafe) {
      const to = from.replace("Index.md", "index.md");
      const step = renameStep(from, to);
      expect(step.command).toBeNull();
      expect(step.text).toBe(`rename ${from} to ${to}`);
    }
    const otherSide = renameStep("docs/Index.md", "docs/it's/index.md");
    expect(otherSide.command).toBeNull();
    expect(otherSide.text).toBe("rename docs/Index.md to docs/it's/index.md");
  });

  test("the refusal prints the quoted command and keeps the rest of message, hint, input and exit code", () => {
    const root = fixture();
    const exact = "my guide/index.md";
    placeTwin(root, "my guide/Index.md", exact);
    const err = refusal(root, exact);

    expect(err.type).toBe("conflict");
    expect(EXIT_CODES[err.type]).toBe(5);
    expect(err.message).toContain("docs/my guide/Index.md stands in the place of index.md on this disk");
    expect(err.message).toContain(
      "nothing was written — run `git mv 'docs/my guide/Index.md' 'docs/my guide/index.md'`, then run sync again.",
    );
    expect(err.hint).toBe("run `git mv 'docs/my guide/Index.md' 'docs/my guide/index.md'`, then run sync again");
    expect(err.input).toEqual({ path: "docs/my guide/index.md" });
  });

  const sentenceOnly = (_name: string, twin: string, exact: string) => {
    const root = fixture();
    placeTwin(root, twin, exact);
    const err = refusal(root, exact);
    const sentence = `rename docs/${twin} to docs/${exact}`;

    expect(err.type).toBe("conflict");
    expect(err.message).toContain(sentence);
    expect(err.hint).toContain(sentence);
    expect(`${err.message}\n${err.hint}`).not.toContain("git mv");
    expect(err.input).toEqual({ path: `docs/${exact}` });
  };
  const title = "the refusal for a %s prints the rename sentence in message and hint and no command";
  test.each([["single quote", "docs/it's/Index.md", "docs/it's/index.md"]])(title, sentenceOnly);
  // Windows allows no line break in a file name.
  test.skipIf(process.platform === "win32").each([["line break", "docs/a\nb/Index.md", "docs/a\nb/index.md"]])(
    title,
    sentenceOnly,
  );

  test("the printed command runs in sh with three arguments and does not evaluate the folder name", () => {
    const root = fixture();
    mkdirSync(join(root, ".git"), { recursive: true });
    const bin = join(root, "bin");
    const argsFile = join(root, "args.txt");
    mkdirSync(bin, { recursive: true });
    const git = join(bin, "git");
    writeFileSync(
      git,
      '#!/bin/sh\n: > "$ARGS_FILE"\nfor arg in "$@"; do printf \'%s\\n\' "$arg" >> "$ARGS_FILE"; done\n',
    );
    chmodSync(git, 0o755);
    const from = "docs/a$(touch X)b/Index.md";
    const to = "docs/a$(touch X)b/index.md";
    placeTwin(root, "a$(touch X)b/Index.md", "a$(touch X)b/index.md");
    const err = refusal(root, "a$(touch X)b/index.md");
    const printed = /`([^`]+)`/u.exec(err.message)?.[1];
    expect(printed).toBe(`git mv '${from}' '${to}'`);

    const result = spawnSync("sh", ["-c", printed as string], {
      cwd: root,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, ARGS_FILE: argsFile },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const args = readFileSync(argsFile, "utf8").split("\n").slice(0, -1);
    expect(args).toEqual(["mv", from, to]);
    expect(args).toHaveLength(3);
    expect(existsSync(join(root, "X"))).toBe(false);
  });
});
