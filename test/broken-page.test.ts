/**
 * One unreadable page does not block `query` and `read` (OCTX-993).
 *
 * A page whose frontmatter cannot be read or parsed is left OUT of the answer instead of failing
 * the command: `query` prints the hits the healthy pages produced and exits 6 with an error that
 * names the broken page's file, field and problem; `read` of a healthy page returns it with one
 * warning per broken page; `read` of the broken page itself keeps today's error word for word.
 * Collecting is opt-in: only these two commands pass a collector to the bundle load, and the
 * indexed build never sees it, so an index is never published from part of the pages.
 *
 * The contract the whole suite enforces: **the content of a field is NEVER shown.** `value` is
 * `null`, and `problem` never repeats the received value either — the marker test below runs every
 * rule of the page schemas (mistyped fields, enums, unions, patterns, custom rules, unparseable
 * YAML) with a marker value, including an address with a login and a made-up token, and asserts the
 * marker never appears in stdout or stderr of `query` or of `read` of ANOTHER page.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { join } from "node:path";
import * as yaml from "js-yaml";
import { run } from "../src/cli";
import { runQuery } from "../src/commands/query";
import { runRead } from "../src/commands/read";
import { runSync } from "../src/commands/sync";
import { loadBundle } from "../src/core/bundle";
import { supportsLadybugNative } from "../src/core/ladybug-native";
import { FIXED_YAML_REASONS, recordsFor } from "../src/core/record-problems";
import { loadRetrievalGraph } from "../src/core/retrieval";
import { LoreError, WarningCollector } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, expectError, fakeAdapter, gitRun } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const PLAIN_CTX: OutputContext = { mode: "plain", color: false };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-broken-page-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs/index.md"),
    '---\ntype: Reference\ntitle: Root\nsummary: root\nokf_version: "0.2"\n---\nRoot.\n',
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write a bundle file under `docs/` (path relative to `docs/`). */
function writeDoc(rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

/** A healthy story both commands return. */
function writeHealthy(): void {
  writeDoc(
    "stories/healthy.md",
    "---\ntype: Arc\ntitle: Healthy\nsummary: The healthy zephyr story.\n---\nZephyr body mentions archive.\n",
  );
}

/** One broken page: `tags` is text where a list belongs. */
function writeBrokenTags(): void {
  writeDoc(
    "stories/broken-tags.md",
    '---\ntype: Arc\ntitle: Broken\nsummary: broken\ntags: "SECRET-MARKER-993"\n---\nBody.\n',
  );
}

/** Run `query` directly (the in-memory reference path) and return code, streams and the thrown error. */
function query(
  args: readonly string[],
  output: OutputContext = JSON_CTX,
): { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: LoreError } {
  const stdout = capture();
  const stderr = capture();
  let code = -1;
  let error: LoreError | undefined;
  try {
    const result = runQuery({ root, output, stdout, stderr, args });
    if (typeof result === "number") {
      code = result;
    } else {
      void result.catch((err: unknown) => {
        error = err as LoreError;
      });
    }
  } catch (err) {
    error = err as LoreError;
  }
  return { code, stdout: stdout.text(), stderr: stderr.text(), error };
}

/** Run `read` directly and return code, streams and the thrown error. */
function read(
  args: readonly string[],
  output: OutputContext = JSON_CTX,
): { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: LoreError } {
  const stdout = capture();
  const stderr = capture();
  let code = -1;
  let error: LoreError | undefined;
  try {
    code = runRead({ root, output, stdout, stderr, args });
  } catch (err) {
    error = err as LoreError;
  }
  return { code, stdout: stdout.text(), stderr: stderr.text(), error };
}

/** The bytes of every file under `docs/`, so a command can be proven not to have changed them. */
function docsBytes(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files[abs] = readFileSync(abs, "utf8");
    }
  };
  walk(join(root, "docs"));
  return files;
}

const BROKEN_TAGS_RECORD = {
  file: "docs/stories/broken-tags.md",
  id: "stories/broken-tags",
  field: "tags",
  value: null,
  problem: "expected array, found text",
};

describe("query — one unreadable page does not block the answer (OCTX-993)", () => {
  test("prints the healthy hits, then exits 6 naming file, field and problem — never the value", () => {
    writeHealthy();
    writeBrokenTags();
    const stdout = capture();
    const stderr = capture();
    const err = expectError("validation", () => runQuery({ root, output: JSON_CTX, stdout, stderr, args: ["zephyr"] }));
    const envelope = JSON.parse(stdout.text()) as {
      kind: string;
      data: { hits: { id: string }[] };
      recordProblems: unknown;
    };
    expect(envelope.kind).toBe("query.results");
    expect(envelope.data.hits.map((hit) => hit.id)).toEqual(["stories/healthy"]);
    expect(envelope.recordProblems).toEqual({ incomplete: true, unreadable: [BROKEN_TAGS_RECORD], newer: [] });
    expect(err.message).toBe(
      'the answer is incomplete: docs/stories/broken-tags.md can\'t be read (field "tags": expected array, found text)',
    );
    expect(err.hint).toBe("fix the page, then run the command again; `opum-context validate` lists every problem");
    expect(err.input).toEqual({ reason: "record_unreadable", records: [BROKEN_TAGS_RECORD] });
    // The page's content is never shown, in any stream or structure.
    expect(`${stdout.text()} ${stderr.text()} ${err.message} ${err.hint} ${JSON.stringify(err.input)}`).not.toContain(
      "SECRET-MARKER-993",
    );
    expect(stderr.text()).toBe("");
  });

  test("zero hits still exits 6 and reports the broken page", () => {
    writeBrokenTags();
    const { stdout, error } = query(["nonexistentterm"]);
    expect(error?.type).toBe("validation");
    const envelope = JSON.parse(stdout) as { data: { total: number; shown: number } };
    expect(envelope.data).toMatchObject({ total: 0, shown: 0 });
  });

  test("`opum-context query --json` over a broken page: one envelope on stdout, one error object on stderr", async () => {
    writeHealthy();
    writeBrokenTags();
    // A non-concept file draws a load advisory — if the incomplete path flushed advisories beside
    // the error, stderr would not parse as one object (the "also print warnings" break).
    writeDoc("plain-note.md", "no frontmatter here, just text.\n");
    const stdout = capture();
    const stderr = capture();
    const code = await run(["bun", "cli", "query", "zephyr", "--json"], { cwd: root, stdout, stderr, isTTY: false });
    expect(code).toBe(6);
    const envelope = JSON.parse(stdout.text()) as { recordProblems: { incomplete: boolean } };
    expect(envelope.recordProblems.incomplete).toBe(true);
    const errorEnvelope = JSON.parse(stderr.text()) as { error_type: string; input: { reason: string } };
    expect(errorEnvelope.error_type).toBe("validation");
    expect(errorEnvelope.input.reason).toBe("record_unreadable");
  });

  test("text mode ends stdout with the Incomplete line and throws the error", () => {
    writeHealthy();
    writeBrokenTags();
    const { stdout, error } = query(["zephyr"], PLAIN_CTX);
    expect(error?.type).toBe("validation");
    expect(stdout).toContain('query "zephyr": 1 match');
    expect(stdout).toContain("stories/healthy");
    expect(stdout.endsWith("Incomplete: 1 page can't be read.\n")).toBe(true);
  });

  test("with several broken pages the error names the first (in walk order) and the count of the rest", () => {
    writeBrokenTags();
    writeDoc("adr/broken-status.md", '---\ntype: ADR\nstatus: "not-a-status"\n---\nBody.\n');
    writeDoc("bad/yaml.md", "---\ntype: Reference\ntags: [unclosed\n---\nBody.\n");
    const { error } = query([]);
    expect(error?.message).toBe(
      'the answer is incomplete: docs/adr/broken-status.md can\'t be read (field "status": Invalid option: expected one of "draft"|"stable"|"deprecated"), and 2 more',
    );
  });

  test("a broken root index keeps today's refusal: exit 6, empty stdout", () => {
    writeHealthy();
    writeFileSync(join(root, "docs/index.md"), "---\nokf_version: [unclosed\n---\n");
    const stdout = capture();
    const err = expectError("validation", () =>
      runQuery({ root, output: JSON_CTX, stdout, stderr: capture(), args: ["zephyr"] }),
    );
    expect(err.message).toContain("not valid YAML");
    expect(stdout.text()).toBe("");
  });
});

describe("read — one unreadable page does not block another (OCTX-993)", () => {
  test("a healthy page beside a broken one: exit 0, the page, one warning, recordProblems incomplete:false", () => {
    writeHealthy();
    writeBrokenTags();
    const { code, stdout, stderr, error } = read(["stories/healthy"]);
    expect(error).toBeUndefined();
    expect(code).toBe(0);
    const envelope = JSON.parse(stdout) as {
      kind: string;
      data: { id: string; body: string };
      recordProblems: unknown;
    };
    expect(envelope.kind).toBe("read.concept");
    expect(envelope.data.id).toBe("stories/healthy");
    expect(envelope.data.body).toContain("Zephyr body mentions archive.");
    expect(envelope.recordProblems).toEqual({ incomplete: false, unreadable: [BROKEN_TAGS_RECORD], newer: [] });
    expect(stderr).toBe(
      'warning: docs/stories/broken-tags.md can\'t be read (field "tags": expected array, found text); this page is complete\n',
    );
  });

  test("a clean bundle: no recordProblems key, no warning — the envelope is byte-identical to what it was", () => {
    writeHealthy();
    const { code, stdout, stderr, error } = read(["stories/healthy"]);
    expect(error).toBeUndefined();
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).not.toHaveProperty("recordProblems");
    expect(stderr).toBe("");
  });

  test("the broken page itself keeps today's error word for word, with empty stdout", () => {
    writeBrokenTags();
    // The error the strict loader throws today — the one `read` must keep byte-for-byte.
    const today = expectError("validation", () => loadBundle(join(root, "docs")));
    const stdout = capture();
    const err = expectError("validation", () =>
      runRead({ root, output: JSON_CTX, stdout, stderr: capture(), args: ["stories/broken-tags"] }),
    );
    expect(err.message).toBe(today.message);
    expect(err.hint).toBe(today.hint);
    expect(err.input).toEqual(today.input);
    expect(stdout.text()).toBe("");
  });

  test("an unknown id keeps today's error, and the hint names the broken files", () => {
    writeBrokenTags();
    const err = expectError("not_found", () =>
      runRead({ root, output: JSON_CTX, stdout: capture(), stderr: capture(), args: ["stories/absent"] }),
    );
    expect(err.message).toBe('concept "stories/absent" is not in the bundle');
    expect(err.hint).toBe(
      "docs/stories/broken-tags.md can't be read; fix the page, then run the command again; `opum-context validate` lists every problem",
    );
  });
});

describe("the content of a field is never shown (OCTX-993 marker test)", () => {
  // Obviously invented values: an address with a login, and a made-up token. Neither may appear in
  // stdout or stderr of `query`, or of `read` of ANOTHER page, in any output mode.
  const ADDRESS = "https://alice:wonderland@example.com/private";
  const TOKEN = "made-up-token-993-not-a-real-key";
  const MARKER = "MARKER-993-NOT-FOR-OUTPUT";

  /** One broken page per rule kind of the page schemas, each receiving a value that carries a marker. */
  function writeAllRules(): void {
    writeHealthy();
    writeDoc("arcs/tags.md", `---\ntype: Arc\ntags: "${TOKEN}"\n---\nBody.\n`); // mistyped field
    writeDoc("adr/status.md", `---\ntype: ADR\nstatus: "${ADDRESS}"\n---\nBody.\n`); // enum
    writeDoc("reference/timestamp.md", `---\ntype: Reference\ntimestamp: "${MARKER}"\n---\nBody.\n`); // datetime pattern
    writeDoc("reference/stale.md", `---\ntype: Reference\nstale_after: "${MARKER}"\n---\nBody.\n`); // date pattern
    writeDoc(
      "reference/actor.md",
      `---\ntype: Reference\nsources:\n  - resource: r\n    author: "${MARKER}"\n---\nBody.\n`,
    ); // actor pattern
    writeDoc("arcs/union.md", `---\ntype: Arc\nsupersedes:\n  m: "${MARKER}"\n---\nBody.\n`); // union
    writeDoc("reference/toosmall.md", '---\ntype: Reference\nsources:\n  - resource: ""\n---\nBody.\n'); // min(1)
    writeDoc("arcs/literal.md", "---\ntype: arc\n---\nBody.\n"); // type literal (case-folded spelling)
    writeDoc("reference/refined.md", '---\ntype: Reference\nverified:\n  by: ok/x\n  at: "2026-13-99"\n---\nBody.\n'); // custom rule
    writeDoc("bad/yaml.md", `---\ntype: Reference\ntags: [${MARKER}\n---\nBody.\n`); // unparseable YAML
  }

  const surfaces = (result: { readonly stdout: string; readonly stderr: string; readonly error?: LoreError }): string =>
    `${result.stdout} ${result.stderr} ${
      result.error === undefined
        ? ""
        : `${result.error.message} ${result.error.hint ?? ""} ${JSON.stringify(result.error.input ?? {})}`
    }`;

  test("query: neither the address, the token nor the marker appears in any mode", () => {
    writeAllRules();
    for (const output of [JSON_CTX, PLAIN_CTX]) {
      const result = query(["zephyr"], output);
      expect(result.error?.type).toBe("validation");
      const all = surfaces(result);
      expect(all).not.toContain(ADDRESS);
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(MARKER);
    }
  });

  test("read of ANOTHER page: neither the address, the token nor the marker appears in any mode", () => {
    writeAllRules();
    for (const output of [JSON_CTX, PLAIN_CTX]) {
      const result = read(["stories/healthy"], output);
      expect(result.error).toBeUndefined();
      expect(result.code).toBe(0);
      const all = surfaces(result);
      expect(all).not.toContain(ADDRESS);
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(MARKER);
    }
  });

  test("every rule's record names a value-free problem, and value is always null", () => {
    writeAllRules();
    const { stdout } = query(["zephyr"]);
    const envelope = JSON.parse(stdout) as {
      recordProblems: { unreadable: { file: string; field: string | null; value: null; problem: string }[] };
    };
    expect(envelope.recordProblems.unreadable).toHaveLength(10);
    for (const record of envelope.recordProblems.unreadable) {
      expect(record.value).toBeNull();
      // The received value appears in no problem text, whatever the rule.
      expect(record.problem).not.toContain(ADDRESS);
      expect(record.problem).not.toContain(TOKEN);
      expect(record.problem).not.toContain(MARKER);
      // None of these rules falls back; the rule table below goes through all of them.
      expect(record.problem).not.toContain("the value isn't allowed here");
    }
    const byFile = new Map(envelope.recordProblems.unreadable.map((record) => [record.file, record]));
    expect(byFile.get("docs/arcs/tags.md")).toMatchObject({ field: "tags", problem: "expected array, found text" });
    expect(byFile.get("docs/adr/status.md")?.field).toBe("status");
    expect(byFile.get("docs/reference/stale.md")?.field).toBe("stale_after");
    expect(byFile.get("docs/arcs/literal.md")?.field).toBe("type");
    // Unparseable YAML has no field to name, and the parser's reason carries line and column.
    expect(byFile.get("docs/bad/yaml.md")).toMatchObject({ field: null });
    expect(byFile.get("docs/bad/yaml.md")?.problem).toMatch(/\(\d+:\d+\)$/);
  });

  // Windows forbids the raw ESC byte in a file name (the same fixture limitation as query.test.ts's
  // LORE-158); the sanitization under test is platform-independent and stays covered on POSIX.
  test.skipIf(process.platform === "win32")(
    "a broken file whose NAME carries a control character is sanitized as elsewhere",
    () => {
      writeDoc("arcs/hack\x1b[31m.md", '---\ntype: Arc\ntags: "x"\n---\nBody.\n');
      const stdout = capture();
      const stderr = capture();
      const err = expectError("validation", () => runQuery({ root, output: JSON_CTX, stdout, stderr, args: [] }));
      const all = `${stdout.text()} ${stderr.text()} ${err.message} ${err.hint ?? ""}`;
      // No raw control byte survives into any stream: the text names the file with the ANSI
      // sequence removed whole (the same convention query.ts's own id sanitization uses), and the
      // JSON record carries the escaped real name (JSON.stringify escapes the control byte).
      expect(all).not.toContain("\x1b");
      expect(stdout.text()).toContain("docs/arcs/hack\\u001b[31m.md");
      expect(err.message).toContain("docs/arcs/hack.md");
    },
  );
});

describe("a parser reason never repeats text of the page (OCTX-993)", () => {
  const MARK = "MARKER-993-NOT-FOR-OUTPUT";

  /** Frontmatter lines that make the parser fail, or a field rule refuse, around a marker. */
  const CASES: ReadonlyArray<readonly [string, string]> = [
    ["an alias", `title: *${MARK}`],
    ["emphasis read as an alias by accident", `summary: **${MARK}**`],
    ["an unknown scalar tag", `title: !${MARK} x`],
    ["an unknown sequence tag", `title: !${MARK} [a]`],
    ["an invalid tag name", `title: !${MARK}"x y`],
    ["an undeclared tag handle", `title: !${MARK}!x y`],
    ["a duplicated key", `${MARK}: 1\n${MARK}: 2`],
    ["a quoted value over several lines, never closed", `title: "first\n  ${MARK}`],
    ["a mistyped block value over several lines", `tags: |\n  first\n  ${MARK}`],
    ["a key that is the marker, with a broken value", `${MARK}: [unclosed`],
    ["a key that is the marker, beside a mistyped field", `${MARK}: 1\ntags: x`],
  ];

  /** The whole CLI, so stderr is what a caller sees. */
  async function cli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout = capture();
    const stderr = capture();
    const code = await run(["bun", "cli", ...args], { cwd: root, stdout, stderr, isTTY: false });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  }

  test.each(CASES)("%s: query and read of another page, text and --json", async (_name, lines) => {
    writeHealthy();
    writeDoc("arcs/marked.md", `---\ntype: Arc\n${lines}\n---\nBody.\n`);
    for (const mode of [[], ["--json"]]) {
      const asked = await cli(["query", "zephyr", ...mode]);
      expect(asked.code).toBe(6);
      expect(asked.stdout).toContain("stories/healthy");
      expect(asked.stderr).toContain("docs/arcs/marked.md");
      const other = await cli(["read", "stories/healthy", ...mode]);
      expect(other.code).toBe(0);
      expect(other.stderr).toContain("docs/arcs/marked.md");
      for (const text of [asked.stdout, asked.stderr, other.stdout, other.stderr]) {
        expect(text).not.toContain(MARK);
      }
    }
  });

  function problemOf(lines: string): string {
    writeDoc("arcs/marked.md", `---\ntype: Arc\n${lines}\n---\nBody.\n`);
    const envelope = JSON.parse(query([]).stdout) as { recordProblems: { unreadable: { problem: string }[] } };
    return envelope.recordProblems.unreadable[0]?.problem as string;
  }

  test("an allowed reason is kept with line and column; any other becomes the fixed text", () => {
    expect(problemOf("a: 1\na: 2")).toBe("duplicated mapping key (4:1)");
    expect(problemOf(`title: *${MARK}`)).toMatch(/^the header isn't valid YAML \(\d+:\d+\)$/);
  });

  test("a reason a later library version adds falls under the fixed text by itself", () => {
    const added = "tag suffix cannot contain exclamation marks";
    expect(FIXED_YAML_REASONS.has(added)).toBe(true);
    expect(FIXED_YAML_REASONS.has(`${added}: ${MARK}`)).toBe(false);
  });

  test("lore's own expansion guard keeps its text", () => {
    expect(problemOf("a: &a\n  b: *a")).toContain("cyclic YAML anchor");
  });

  test("the allow-list matches the texts of the installed library", () => {
    const source = readFileSync(join(import.meta.dir, "../node_modules/js-yaml/dist/js-yaml.mjs"), "utf8");
    const literal = String.raw`("(?:[^"\\\n]|\\.)*"|\x60[^\x60\n]*\x60)`;
    const found = new Set<string>();
    for (const pattern of [
      String.raw`throwError(?:\$1)?\(state, ${literal}`,
      String.raw`throwErrorAt\(\w+, \w+, ${literal}`,
      String.raw`new YAMLException\(${literal}`,
      String.raw`return ("[a-z][^"\n]* [^"\n]*")`,
    ]) {
      for (const match of source.matchAll(new RegExp(pattern, "g"))) found.add((match[1] as string).slice(1, -1));
    }
    // Built around page text, so never on the list.
    const quotingThePage = [
      "cannot resolve a node with !<${tagName}> explicit tag",
      'recursive alias "${name}" is not supported for tag ${anchor.tag.tagName} because it uses finalize()',
      "tag name cannot contain such characters: ${tagName}",
      'there is a previously declared suffix for "${handle}" tag handle',
      'undeclared tag handle "${tagHandle}"',
      'unidentified alias "${name}"',
      "unknown ${nodeKind} tag !<${tagName}>",
      "unknown scalar tag !<${tagName}>",
    ];
    // A limit of the library or of our load options: listed with its default number, or unreachable.
    const limits = [
      "aliases exceeded maxAliases (${state.maxAliases})",
      "merge keys exceeded maxTotalMergeKeys (${state.maxTotalMergeKeys})",
      "nesting exceeded maxDepth (${state.maxDepth})",
    ];
    const notFromLoading = ["unacceptable kind of an object to dump ${Object.prototype.toString.call(object)}"];
    const listed = [...FIXED_YAML_REASONS].filter((reason) => !/\(\d+\)$/.test(reason));
    expect([...found].sort()).toEqual([...listed, ...quotingThePage, ...limits, ...notFromLoading].sort());
    // A reason passed as a variable is one this test cannot read, so a new one has to be looked at.
    const variables = [...source.matchAll(/throwError(?:\$1)?\(state, (?!["`])([^)\n]*)\)/g)].map((m) => m[1]);
    expect([...new Set(variables)].sort()).toEqual(["err", "message"]);
  });

  test("the two listed limits are the ones the library applies", () => {
    expect(problemOf(`a: ${"[".repeat(120)}${"]".repeat(120)}`)).toMatch(/^nesting exceeded maxDepth \(100\) /);
  });

  // Our load schemas have no merge tag, so no page reaches this limit; the library is asked directly.
  test("the merge-key limit is listed with the library's own number", () => {
    const keys = Array.from({ length: 101 }, (_, index) => `k${index}: 1`).join(", ");
    const text = `- &a {${keys}}\n${"- {<<: *a}\n".repeat(100)}`;
    let caught: unknown;
    try {
      yaml.load(text, { schema: yaml.CORE_SCHEMA.withTags(yaml.mergeTag) });
    } catch (err) {
      caught = err;
    }
    const reason = (caught as yaml.YAMLException).reason;
    expect(reason).toBe("merge keys exceeded maxTotalMergeKeys (10000)");
    expect(FIXED_YAML_REASONS.has(reason)).toBe(true);
  });

  test("an error that isn't registered gets the fixed text, never its own message", () => {
    const made = new LoreError("validation", `frontmatter in arcs/made.md ${MARK}`, MARK, { path: "arcs/made.md" });
    const [record] = recordsFor(new Map([["arcs/made.md", made]]), "docs");
    expect(record?.problem).toBe("the header isn't valid YAML");
    expect(JSON.stringify(record)).not.toContain(MARK);
  });

  test("a schema message that isn't registered gets the fixed text, never its own message", () => {
    const issues = [{ path: "title", message: `Invalid title "${MARK}"` }];
    const made = new LoreError("validation", "made", undefined, { type: "Arc", issues });
    const [record] = recordsFor(new Map([["arcs/made.md", made]]), "docs");
    expect(record?.field).toBe("title");
    expect(record?.problem).toBe("the value isn't allowed here");
    expect(JSON.stringify(record)).not.toContain(MARK);
  });

  test("the registered error for a missing closing fence keeps its fixed words", () => {
    writeFileSync(join(root, "docs/index.md"), '---\nokf_version: "0.3"\ntitle: Docs\n---\n');
    writeDoc("arcs/marked.md", "---\ntype: Arc\nBody.\n");
    const envelope = JSON.parse(query([]).stdout) as { recordProblems: { unreadable: { problem: string }[] } };
    expect(envelope.recordProblems.unreadable[0]?.problem).toBe("has no closing --- line");
  });

  test.each([
    ["type: ''\ntitle: t\n---\n", "has an invalid `type` (must be a non-empty string)"],
    ["title: t\ntype: null\n---\n", "is missing a `type`"],
    ["type: Arc\n---x\n", "has a malformed closing fence (extra characters after the closing ---)"],
  ])("a registered whole-page error keeps its fixed words: %j", (rest, problem) => {
    writeDoc("arcs/marked.md", `---\n${rest}Body.\n`);
    const envelope = JSON.parse(query([]).stdout) as { recordProblems: { unreadable: { problem: string }[] } };
    expect(envelope.recordProblems.unreadable[0]?.problem).toBe(problem);
  });

  // The opening `---` is line 1, as an editor shows it: the repeated key is on line 4 of each file,
  // and on line 6 when two blank lines stand above the fence.
  const page = "---\ntype: Arc\na: 1\na: 2\n---\nBody.\n";
  test.each([
    ["LF", page, 4],
    ["CRLF", page.replaceAll("\n", "\r\n"), 4],
    ["a byte-order mark", `\uFEFF${page}`, 4],
    ["a byte-order mark and CRLF", `\uFEFF${page.replaceAll("\n", "\r\n")}`, 4],
    ["blank lines above the fence", `\n\n${page}`, 6],
  ])("the line counts from the start of the file: %s", (_name, contents, line) => {
    writeHealthy();
    writeDoc("arcs/marked.md", contents);
    const expected = `duplicated mapping key (${line}:1)`;
    const asked = query(["zephyr"]);
    const other = read(["stories/healthy"]);
    for (const result of [asked, other]) {
      const envelope = JSON.parse(result.stdout) as { recordProblems: { unreadable: { problem: string }[] } };
      expect(envelope.recordProblems.unreadable[0]?.problem).toBe(expected);
    }
    expect(asked.error?.message).toContain(expected);
    expect(other.stderr).toContain(expected);
    // The broken page itself keeps the parser's own count, within the header.
    expect(read(["arcs/marked"]).error?.message).toContain("(3:1)");
  });
});

describe("the field is named as the frontmatter writes it (OCTX-993)", () => {
  function recordOf(frontmatter: string): { field: string | null; problem: string } {
    writeDoc("reference/fields.md", `---\n${frontmatter}\n---\nBody.\n`);
    const envelope = JSON.parse(query([]).stdout) as {
      recordProblems: { unreadable: { field: string | null; problem: string }[] };
    };
    return envelope.recordProblems.unreadable[0] as { field: string | null; problem: string };
  }

  test("a computation parameter, not `runtime`", () => {
    const record = recordOf(
      'type: Attested Computation\nruntime: r\nparameters:\n  - name: a\n    type: b\n    required: "yes"',
    );
    expect(record.field).toBe("parameters.0.required");
  });

  test("`generated.by`, not `by`", () => {
    expect(recordOf("type: Reference\ngenerated:\n  by: nobody").field).toBe("generated.by");
  });

  test("further problems carry their field; three are named, the rest counted", () => {
    const record = recordOf(`type: Reference\nsources:\n${'  - resource: ""\n'.repeat(5).trimEnd()}`);
    expect(record.field).toBe("sources.0.resource");
    const small = "Too small: expected string to have >=1 characters";
    expect(record.problem).toBe(
      `${small}; field "sources.1.resource": ${small}; field "sources.2.resource": ${small}; and 2 more`,
    );
  });
});

describe("every rule of the page schemas has a text of its own (OCTX-993)", () => {
  // Every bad value is MARK or holds BAD, so one look finds a repeated value. A blank value has
  // nothing to repeat; its exact expected text shows that the pattern is gone.
  const MARK = "MARKER-993-NOT-FOR-OUTPUT";
  const BAD = "993993";
  const BLANK = '"   "';

  const PROFILE = [
    "[profile]",
    'name = "custom"',
    'okf_version = "0.2"',
    "[base.fields]",
    "type = { required = true }",
    "[[types]]",
    'name = "Widget"',
    "[types.fields]",
    "must = { required = true }",
    "label = {}",
    'count = { kind = "integer" }',
    'size = { kind = "number" }',
    'done = { kind = "boolean" }',
    'when = { kind = "datetime" }',
    'one = { enum = ["only"] }',
    'pick = { enum = ["a", "b"] }',
    'names = { kind = "list" }',
    'picks = { kind = "list", items = { enum = ["a", "b"] } }',
    "[[types]]",
    'name = "Gadget"',
    'aliases = ["Gizmo"]',
  ].join("\n");

  const arc = (lines: string): string => `type: Arc\n${lines}`;
  const ref = (lines: string): string => `type: Reference\n${lines}`;
  const comp = (lines: string): string => `type: Attested Computation\n${lines}`;
  const widget = (lines: string): string => `type: Widget\nmust: m\n${lines}`;
  const relation = (lines: string): string => arc(`relations:\n  - ${lines.replaceAll("\n", "\n    ")}`);

  const text = "expected text, found number";
  const blank = "must not be blank";
  const small = "Too small: expected string to have >=1 characters";
  const actor = "must use producer/version, human:<id>, or process:<id>";
  const date = "Invalid ISO date";
  const datetime = "Invalid ISO datetime";
  const lifecycle = 'Invalid option: expected one of "draft"|"stable"|"deprecated"';

  /** Rules that refuse a page: the name, the frontmatter, the field and the problem. */
  type Rule = readonly [string, string, string | null, string];

  const BUILTIN: readonly Rule[] = [
    ["type: missing", `title: ${MARK}`, null, "is missing a `type`"],
    ["type: not text", `type: ${BAD}`, null, "has an invalid `type` (must be a non-empty string)"],
    ["type: spelling", "type: reference", "type", 'Invalid input: expected "Reference"'],
    ["a text field", ref(`title: ${BAD}`), "title", text],
    ["a datetime field", ref(`timestamp: ${MARK}`), "timestamp", datetime],
    ["a list field", ref(`tags: ${MARK}`), "tags", "expected array, found text"],
    ["a list item", ref(`tags: [${BAD}]`), "tags.0", text],
    ["supersedes", arc(`supersedes:\n  m: ${MARK}`), "supersedes", "Invalid input"],
    ["superseded_by", arc(`superseded_by: [${BAD}]`), "superseded_by", "Invalid input"],
    ["relations: not a list", arc(`relations: ${MARK}`), "relations", "expected array, found text"],
    ["relations: not a mapping", arc(`relations: [${MARK}]`), "relations.0", "expected object, found text"],
    ["kind: missing", relation(`target: ${MARK}`), "relations.0.kind", "expected text, found nothing"],
    ["kind: blank", relation(`kind: ""\ntarget: a`), "relations.0.kind", blank],
    ["target: blank", relation(`kind: requires\ntarget: ${BLANK}`), "relations.0.target", blank],
    ["statement: blank", relation(`kind: requires\ntarget: a\nstatement: ""`), "relations.0.statement", blank],
    ["version: blank", relation(`kind: requires\ntarget: a\nversion: ""`), "relations.0.version", blank],
    [
      "version: neither",
      relation(`kind: requires\ntarget: a\nversion: [${MARK}]`),
      "relations.0.version",
      "Invalid input",
    ],
    ["claim_outcome: blank", arc('claim_outcome: ""'), "claim_outcome", blank],
    ["claim_evidence_level: blank", arc(`claim_evidence_level: ${BLANK}`), "claim_evidence_level", blank],
    ["claim_version: blank", arc('claim_version: ""'), "claim_version", blank],
    ["a claim field: neither", arc(`claim_outcome: [${MARK}]`), "claim_outcome", "Invalid input"],
    ["lifecycle status", ref(`status: ${MARK}`), "status", lifecycle],
    [
      "lore_task_status",
      ref(`lore_task_status: ${MARK}`),
      "lore_task_status",
      lifecycleOf("todo", "in-progress", "done"),
    ],
    ["stale_after", ref(`stale_after: ${MARK}`), "stale_after", date],
    ["generated: not a mapping", ref(`generated: ${MARK}`), "generated", "expected object, found text"],
    ["generated.by", ref(`generated:\n  by: ${MARK}`), "generated.by", actor],
    ["generated.at", ref(`generated:\n  by: human:a\n  at: ${MARK}`), "generated.at", datetime],
    ["sources: not a list", ref(`sources: ${MARK}`), "sources", "expected array, found text"],
    ["source.resource", ref('sources:\n  - resource: ""'), "sources.0.resource", small],
    ["source.id", ref('sources:\n  - resource: r\n    id: ""'), "sources.0.id", small],
    ["source.title", ref('sources:\n  - resource: r\n    title: ""'), "sources.0.title", small],
    ["source.author", ref(`sources:\n  - resource: r\n    author: ${MARK}`), "sources.0.author", actor],
    [
      "usage_count: not a whole number",
      ref(`sources:\n  - resource: r\n    usage_count: 1.${BAD}`),
      "sources.0.usage_count",
      "expected integer, found number",
    ],
    [
      "usage_count: negative",
      ref(`sources:\n  - resource: r\n    usage_count: -${BAD}`),
      "sources.0.usage_count",
      "Too small: expected number to be >=0",
    ],
    ["last_modified", ref(`sources:\n  - resource: r\n    last_modified: ${MARK}`), "sources.0.last_modified", date],
    ["usage_window.from", ref(`usage_window:\n  from: ${MARK}\n  to: "2026-01-01"`), "usage_window.from", date],
    ["usage_window.to", ref(`usage_window:\n  from: "2026-01-01"\n  to: ${MARK}`), "usage_window.to", date],
    ["verified: neither", ref(`verified: ${MARK}`), "verified", "Invalid input"],
    ["runtime", comp('runtime: ""'), "runtime", small],
    ["computation", comp('runtime: r\ncomputation: ""'), "computation", small],
    ["parameters: not a list", comp(`runtime: r\nparameters: ${MARK}`), "parameters", "expected array, found text"],
    [
      "parameter.name and .type",
      comp('runtime: r\nparameters:\n  - name: ""\n    type: t\n    required: true'),
      "parameters.0.name",
      small,
    ],
    [
      "parameter.required",
      comp(`runtime: r\nparameters:\n  - name: n\n    type: t\n    required: ${MARK}`),
      "parameters.0.required",
      "expected boolean, found text",
    ],
    ["executor.resource", comp('runtime: r\nexecutor:\n  resource: ""'), "executor.resource", small],
    ["executor.receipt", comp('runtime: r\nexecutor:\n  resource: r\n  receipt: [""]'), "executor.receipt.0", small],
    ["attester.resource", comp('runtime: r\nattester:\n  resource: ""'), "attester.resource", small],
  ];

  const CUSTOM: readonly Rule[] = [
    ["required: missing", `type: Widget\nlabel: ${MARK}`, "must", "expected text, found nothing"],
    ["integer: text", widget(`count: ${MARK}`), "count", "expected number, found text"],
    ["integer: fraction", widget(`count: 1.${BAD}`), "count", "expected integer, found number"],
    [
      "integer: too big",
      widget(`count: ${BAD}${BAD}${BAD}`),
      "count",
      "Too big: expected int to be <=9007199254740991",
    ],
    [
      "integer: too small",
      widget(`count: -${BAD}${BAD}${BAD}`),
      "count",
      "Too small: expected int to be >=-9007199254740991",
    ],
    ["number", widget(`size: ${MARK}`), "size", "expected number, found text"],
    ["boolean", widget(`done: ${MARK}`), "done", "expected boolean, found text"],
    ["datetime", widget(`when: ${MARK}`), "when", datetime],
    ["enum of one", widget(`one: ${MARK}`), "one", 'Invalid input: expected "only"'],
    ["enum of two", widget(`pick: ${MARK}`), "pick", 'Invalid option: expected one of "a"|"b"'],
    ["enum in a list", widget(`picks: [${MARK}]`), "picks.0", 'Invalid option: expected one of "a"|"b"'],
    ["a list of text", widget(`names: [${BAD}]`), "names.0", text],
    ["type: spelling with an alias", "type: gadget", "type", 'Invalid option: expected one of "Gadget"|"Gizmo"'],
  ];

  function lifecycleOf(...values: string[]): string {
    return `Invalid option: expected one of ${values.map((value) => `"${value}"`).join("|")}`;
  }

  test.each([
    ...BUILTIN.map((rule): [...Rule, string] => [...rule, ""]),
    ...CUSTOM.map((rule): [...Rule, string] => [...rule, PROFILE]),
  ])("%s", (_name, frontmatter, field, problem, profile) => {
    if (profile !== "") {
      mkdirSync(join(root, ".opum/context"), { recursive: true });
      writeFileSync(join(root, ".opum/context/profile.toml"), profile);
    }
    writeDoc("reference/rule.md", `---\n${frontmatter}\n---\nBody.\n`);
    const envelope = JSON.parse(query([]).stdout) as {
      recordProblems: { unreadable: { file: string; field: string | null; problem: string }[] };
    };
    const record = envelope.recordProblems.unreadable.find((entry) => entry.file === "docs/reference/rule.md");
    expect(record).toMatchObject({ field, problem });
    expect(record?.problem).not.toContain("the value isn't allowed here");
    expect(record?.problem).not.toContain(MARK);
    expect(record?.problem).not.toContain(BAD);
  });

  // On OKF 0.3 these only warn: the page loads, and their text is the load's warning, never a
  // record's problem. `query` leaves these warnings out, so the load is asked directly.
  const actor03 = "must be producer/version or <scheme>:<id>";
  test.each([
    ["ACTOR", ref(`generated:\n  by: ${MARK}`), `\`generated.by\`: ${actor03}`],
    [
      "TIMESTAMP pattern",
      ref(`stale_after: ${MARK}`),
      "`stale_after`: must be a YYYY-MM-DD date or an RFC 3339 timestamp",
    ],
    ["TIMESTAMP rule", ref('stale_after: "2026-99-39"'), "`stale_after`: must be a valid date or timestamp"],
    ["TEXT", ref('sources:\n  - resource: "   "'), `\`sources[0].resource\`: ${small}`],
    [
      "int",
      ref(`sources:\n  - resource: r\n    usage_count: 1.${BAD}`),
      "`sources[0].usage_count`: Invalid input: expected int, received number",
    ],
    [
      "nonnegative",
      ref(`sources:\n  - resource: r\n    usage_count: -${BAD}`),
      "`sources[0].usage_count`: Too small: expected number to be >=0",
    ],
    [
      "boolean",
      comp(`runtime: r\nparameters:\n  - name: n\n    type: t\n    required: ${MARK}`),
      "`parameters[0].required`: Invalid input: expected boolean, received string",
    ],
    ["a text key", ref(`title: ${BAD}`), "`title`: Invalid input: expected string, received number"],
    ["a tag", ref(`tags: [${BAD}]`), "`tags[0]`: Invalid input: expected string, received number"],
  ])("OKF 0.3 optional field, %s", (_name, frontmatter, expected) => {
    writeFileSync(join(root, "docs/index.md"), '---\nokf_version: "0.3"\ntitle: Docs\n---\n');
    writeDoc("reference/rule.md", `---\n${frontmatter}\n---\nBody.\n`);
    const warnings = new WarningCollector();
    loadBundle(join(root, "docs"), { warnings });
    const all = warnings.list().join("\n");
    const [field, message] = expected.split(/: (.*)/);
    expect(all).toContain(`${field} in reference/rule.md is malformed: ${message}; the value is kept as written`);
    expect(all).not.toContain("the value isn't allowed here");
    expect(all).not.toContain(MARK);
    expect(all).not.toContain(BAD);
  });

  test("read's warning words a blank field the same way", () => {
    writeHealthy();
    writeDoc("arcs/rule.md", `---\ntype: Arc\nclaim_outcome: ""\n---\nBody.\n`);
    const { stderr } = read(["stories/healthy"], PLAIN_CTX);
    expect(stderr).toContain('field "claim_outcome": must not be blank');
    expect(stderr).not.toContain("pattern");
  });
});

describe("collecting is opt-in — every other command stays strict (OCTX-993)", () => {
  test("check exits 6 because of the broken page alone, with an error-tier finding", async () => {
    // With its section the healthy page has no finding of its own, so the exit code is the broken page's.
    writeDoc(
      "stories/healthy.md",
      "---\ntype: Arc\ntitle: Healthy\nsummary: The healthy zephyr story.\n---\n## Acceptance criteria\n\n- One.\n",
    );
    gitRun(root, ["init"]);
    const check = async () => {
      const stdout = capture();
      const code = await run(["bun", "cli", "check", "--json"], {
        cwd: root,
        stdout,
        stderr: capture(),
        isTTY: false,
      });
      return { code, stdout: stdout.text() };
    };
    expect((await check()).code).toBe(0);
    writeBrokenTags();
    const before = docsBytes();
    const broken = await check();
    expect(broken.code).toBe(6);
    const report = JSON.parse(broken.stdout) as {
      data: { findings: { severity: string; rule: string; file: string }[] };
    };
    expect(report.data.findings).toContainEqual(
      expect.objectContaining({ severity: "error", rule: "frontmatter", file: "stories/broken-tags.md" }),
    );
    expect(docsBytes()).toEqual(before);
  });

  test.each([
    ["rename", ["rename", "stories/healthy", "stories/renamed"]],
    ["link", ["link", "stories/healthy", "TASK-1"]],
  ])("%s exits 6 naming the broken page and leaves every file unchanged", async (_name, args) => {
    writeHealthy();
    writeBrokenTags();
    gitRun(root, ["init"]);
    const before = docsBytes();
    const stdout = capture();
    const stderr = capture();
    const code = await run(["bun", "cli", ...args], { cwd: root, stdout, stderr, isTTY: false });
    expect(code).toBe(6);
    expect(`${stdout.text()}${stderr.text()}`).toContain("stories/broken-tags.md");
    expect(docsBytes()).toEqual(before);
  });

  // Windows has no such file mode, and root reads a file whatever its mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a page that may not be opened keeps the refusal, with no data, for query and read",
    () => {
      writeHealthy();
      writeDoc("stories/locked.md", "---\ntype: Arc\n---\nBody.\n");
      chmodSync(join(root, "docs/stories/locked.md"), 0o000);
      for (const result of [query(["zephyr"]), read(["stories/healthy"])]) {
        expect(result.error?.type).toBe("denied");
        expect(result.stdout).toBe("");
      }
    },
  );

  test("an incomplete query keeps the load's other warnings in text mode, and none beside the JSON error", () => {
    writeHealthy();
    writeBrokenTags();
    writeDoc("plain-note.md", "no frontmatter here, just text.\n");
    expect(query(["zephyr"], PLAIN_CTX).stderr).toContain("plain-note.md");
    expect(query(["zephyr"], JSON_CTX).stderr).toBe("");
  });

  test("loadBundle without a collector still throws on the first broken page", () => {
    writeHealthy();
    writeBrokenTags();
    const err = expectError("validation", () => loadBundle(join(root, "docs")));
    expect(err.message).toContain("stories/broken-tags.md");
  });

  test("sync exits 6 and leaves every file unchanged", async () => {
    writeHealthy();
    writeBrokenTags();
    gitRun(root, ["init"]);
    const before = docsBytes();
    let caught: unknown;
    try {
      await runSync({ root, output: JSON_CTX, args: [], stdout: capture(), stderr: capture() });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect((caught as LoreError).type).toBe("validation");
    expect((caught as Error).message).toContain("stories/broken-tags.md");
    expect(docsBytes()).toEqual(before);
  });
});

describe("the index — a broken page is never part of a published index (OCTX-993)", () => {
  // Windows has no verified index: `policy: "indexed"` answers "unavailable" before it reads a page.
  test.skipIf(!supportsLadybugNative())(
    "the strict index build rejects before anything is published, so the answer comes from the in-memory path",
    async () => {
      writeHealthy();
      writeBrokenTags();
      const adapter = fakeAdapter([], { listTasks: "ok" });
      // The collector `query` passes in — the break "pass the collector to the index build" threads it
      // into the projection source, where the broken page would stop being a failure.
      const malformedByPath = new Map<string, unknown>();
      let caught: unknown;
      try {
        await loadRetrievalGraph({ root, adapter, policy: "indexed", resolveGitCommit: () => null, malformedByPath });
      } catch (err) {
        caught = err;
      }
      // The broken page ends the build: an index is never built from part of the pages.
      expect(caught).toBeInstanceOf(LoreError);
      expect((caught as LoreError).type).toBe("validation");
      expect((caught as Error).message).toContain("stories/broken-tags.md");
      // The collector reached only the reference path, never the build: it stayed empty.
      expect(malformedByPath.size).toBe(0);
      // And nothing was published: the writer layout was never created.
      for (const cache of [".lore/cache/graph/ladybug/1", ".opum/context/cache/graph/ladybug/1"]) {
        expect(existsSync(join(root, cache))).toBe(false);
      }
    },
  );

  test("the same call as a Windows platform answers unavailable before reading a page", async () => {
    writeHealthy();
    writeBrokenTags();
    const adapter = fakeAdapter([], { listTasks: "ok" });
    const malformedByPath = new Map<string, unknown>();
    let caught: unknown;
    try {
      await loadRetrievalGraph({
        root,
        adapter,
        policy: "indexed",
        platform: "win32",
        resolveGitCommit: () => null,
        malformedByPath,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoreError);
    expect((caught as LoreError).type).toBe("validation");
    expect((caught as Error).message).toBe("verified indexed retrieval is unavailable");
    // The answer never read a page: the collector is empty and no cache folder was created.
    expect(malformedByPath.size).toBe(0);
    for (const cache of [".lore/cache/graph/ladybug/1", ".opum/context/cache/graph/ladybug/1"]) {
      expect(existsSync(join(root, cache))).toBe(false);
    }
  });
});
