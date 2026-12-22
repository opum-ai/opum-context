import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { realGitAdapter, resolveHeadSha } from "../src/adapters/git";
import { buildGraph } from "../src/core/bundle";
import { generateIndexes, INDEX_BLOCK_BEGIN, INDEX_BLOCK_END } from "../src/core/indexes";
import { type GitCommit, generateLog, generateLogWithStats, type LogRegeneration } from "../src/core/log";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { concept, gitRun } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V3_PROFILE = profileForBundle(defaultProfile(), V3);
const DATED = { format: "dated" } as const;

const COMMITS: readonly GitCommit[] = [
  { hash: "aaa1111", timestamp: "2026-06-20T10:00:00Z", subject: "Add ADR", files: ["docs/adr/0001.md"] },
  { hash: "bbb2222", timestamp: "2026-06-22T11:00:00Z", subject: "Add story", files: ["docs/stories/one.md"] },
  {
    hash: "ccc3333",
    timestamp: "2026-06-22T09:00:00Z",
    subject: "Earlier story edit",
    files: ["docs/stories/one.md"],
  },
];

const DATED_OUTPUT = [
  "# Change log",
  "",
  "## 2026-06-22",
  "",
  "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
  "- 2026-06-22T09:00:00Z ccc3333 `docs/stories` Earlier story edit",
  "",
  "## 2026-06-20",
  "",
  "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR",
  "",
].join("\n");

/** One parsed entry line, for comparing folder-format and dated logs entry by entry. */
interface EntryView {
  readonly timestamp: string;
  readonly hash: string;
  readonly folder: string;
  readonly subject: string;
}

/** Parse the entries of a simple generated log (test fixtures use plain folder names and subjects). */
function logEntries(text: string, format: "folder" | "dated"): EntryView[] {
  const entries: EntryView[] = [];
  let folder = "";
  for (const line of text.split("\n")) {
    const heading = /^## (.+)$/.exec(line);
    if (heading !== null) {
      folder = (heading[1] ?? "").trim();
      continue;
    }
    if (format === "dated") {
      const entry = /^- (\S+) (\S+) `([^`]+)` (.*)$/.exec(line);
      if (entry !== null) {
        entries.push({
          timestamp: entry[1] as string,
          hash: entry[2] as string,
          folder: entry[3] as string,
          subject: entry[4] as string,
        });
      }
    } else {
      const entry = /^- (\S+) (\S+) (.*)$/.exec(line);
      if (entry !== null) {
        entries.push({
          timestamp: entry[1] as string,
          hash: entry[2] as string,
          folder,
          subject: entry[3] as string,
        });
      }
    }
  }
  return entries;
}

describe("OCTX-954 H1 — dated log and described index lines", () => {
  test("newest date first", () => {
    const out = generateLog(COMMITS, DATED);
    expect(out).toBe(DATED_OUTPUT);
    expect(out.indexOf("## 2026-06-22")).toBeLessThan(out.indexOf("## 2026-06-20"));
    expect(out.startsWith("---")).toBe(false);
  });

  test("each dated entry names its folder", () => {
    const out = generateLog(COMMITS, DATED);
    expect(out).toBe(DATED_OUTPUT);
    expect(out).toContain("- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR");
    expect(out).toContain("- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story");
  });

  test("an old log is converted once and says so", () => {
    const old = generateLog(COMMITS);
    expect(old).toContain("## docs/adr");
    const converted = generateLogWithStats(COMMITS, { ...DATED, existing: old });
    expect(converted.stats.converted).toBe(true);
    expect(converted.stats.leftAlone).toBeUndefined();
    expect(converted.bytes).toBe(DATED_OUTPUT);
    const entryCount = (text: string): number => text.split("\n").filter((line) => line.startsWith("- ")).length;
    expect(entryCount(converted.bytes)).toBe(entryCount(old));

    const oldCrlf = old.replace(/\n/g, "\r\n");
    const fromCrlf = generateLogWithStats(COMMITS, { ...DATED, existing: oldCrlf });
    expect(fromCrlf.stats.converted).toBe(true);
    expect(fromCrlf.bytes).toBe(DATED_OUTPUT.replace(/\n/g, "\r\n"));
    expect(generateLog(COMMITS, { existing: oldCrlf })).toBe(generateLog(COMMITS));
  });

  test("a second dated run changes nothing", () => {
    const first = generateLogWithStats(COMMITS, DATED);
    expect(first.stats.converted).toBeUndefined();
    const second = generateLogWithStats(COMMITS, { ...DATED, existing: first.bytes });
    expect(second.bytes).toBe(first.bytes);
    expect(second.stats.converted).toBeUndefined();
    expect(second.stats.leftAlone).toBeUndefined();
    expect(second.stats.added).toBe(0);
    expect(second.stats.carriedForward).toBe(0);
    expect(second.stats.dropped).toBe(0);

    const converted = generateLogWithStats(COMMITS, { ...DATED, existing: generateLog(COMMITS) });
    const again = generateLogWithStats(COMMITS, { ...DATED, existing: converted.bytes });
    expect(again.bytes).toBe(converted.bytes);
    expect(again.stats.converted).toBeUndefined();
  });

  test("a carried entry keeps its folder and subject", () => {
    const old = generateLog([
      {
        hash: "old1",
        timestamp: "2026-06-01T10:00:00Z",
        subject: "Pre-rewrite ADR edit",
        files: ["docs/adr/0001.md"],
      },
    ]);
    const result = generateLogWithStats(COMMITS, { ...DATED, existing: old });
    expect(result.bytes).toBe(
      [
        "# Change log",
        "",
        "## 2026-06-22",
        "",
        "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
        "- 2026-06-22T09:00:00Z ccc3333 `docs/stories` Earlier story edit",
        "",
        "## 2026-06-20",
        "",
        "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR",
        "",
        "## 2026-06-01",
        "",
        "- 2026-06-01T10:00:00Z old1 `docs/adr` Pre-rewrite ADR edit",
        "",
      ].join("\n"),
    );
    expect(result.stats.converted).toBe(true);
    expect(result.stats.carriedForward).toBe(1);
    expect(result.stats.dropped).toBe(0);
  });

  test("a log with lines sync did not write is left alone", () => {
    const dated = generateLog(COMMITS, DATED);
    const withProse = dated.replace("# Change log\n", "# Change log\n\nHand-written prose.\n");
    const prose = generateLogWithStats(COMMITS, { ...DATED, existing: withProse });
    expect(prose.bytes).toBe(withProse);
    expect(prose.stats.leftAlone).toBe(true);
    // A title whose next non-blank line is prose is not lore's title, so both lines are foreign.
    expect(prose.stats.dropped).toBe(2);
    expect(prose.stats.firstForeign).toBe("# Change log");
    expect(prose.firstForeignLine).toBe(1);
    expect(prose.stats.converted).toBeUndefined();

    const withFrontmatter = `---\nokf_version: "0.3"\n---\n\n${dated}`;
    const frontmatter = generateLogWithStats(COMMITS, { ...DATED, existing: withFrontmatter });
    expect(frontmatter.bytes).toBe(withFrontmatter);
    expect(frontmatter.stats.leftAlone).toBe(true);
    expect(frontmatter.stats.dropped).toBe(3);
    expect(frontmatter.stats.firstForeign).toBe("---");
    expect(frontmatter.firstForeignLine).toBe(1);

    const impossible = [
      "# Change log",
      "",
      "## 2026-02-30",
      "",
      "- 2026-02-28T10:00:00Z good0001 `docs/adr` Real day",
      "",
    ].join("\n");
    const badDate = generateLogWithStats(COMMITS, { ...DATED, existing: impossible });
    expect(badDate.bytes).toBe(impossible);
    expect(badDate.stats.leftAlone).toBe(true);
    expect(badDate.stats.dropped).toBe(2);
    expect(badDate.stats.firstForeign).toBe("# Change log");
    expect(badDate.firstForeignLine).toBe(1);
  });

  test("B1: a non-root ## heading is foreign and leaves the log alone", () => {
    const dated = generateLog(COMMITS, DATED);
    const withNotes = `${dated}\n## Notes\n`;
    const notes = generateLogWithStats(COMMITS, { ...DATED, existing: withNotes });
    expect(notes.bytes).toBe(withNotes);
    expect(notes.stats).toEqual({
      added: 0,
      carriedForward: 0,
      dropped: 1,
      droppedSamples: ["## Notes"],
      firstForeign: "## Notes",
      leftAlone: true,
    });

    const withReleaseHeading = [
      "# Change log",
      "",
      "## 2026-06-22 Release 1.0",
      "",
      "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
      "",
    ].join("\n");
    const release = generateLogWithStats([], { ...DATED, existing: withReleaseHeading });
    expect(release.bytes).toBe(withReleaseHeading);
    expect(release.stats).toEqual({
      added: 0,
      carriedForward: 1,
      dropped: 2,
      droppedSamples: ["# Change log", "## 2026-06-22 Release 1.0"],
      firstForeign: "# Change log",
      leftAlone: true,
    });
    expect(release.firstForeignLine).toBe(1);

    const withSiblingHeading = `${dated}\n## docsite\n`;
    const sibling = generateLogWithStats(COMMITS, { ...DATED, existing: withSiblingHeading });
    expect(sibling.bytes).toBe(withSiblingHeading);
    expect(sibling.stats.leftAlone).toBe(true);
    expect(sibling.stats.dropped).toBe(1);
    expect(sibling.stats.firstForeign).toBe("## docsite");
  });

  test("B2: only # Change log once at the top is Lore's title", () => {
    const dated = generateLog(COMMITS, DATED);
    const wrongTitle = dated.replace("# Change log\n", "# Directory Update Log\n");
    const wrong = generateLogWithStats(COMMITS, { ...DATED, existing: wrongTitle });
    expect(wrong.bytes).toBe(wrongTitle);
    expect(wrong.stats).toEqual({
      added: 0,
      carriedForward: 0,
      dropped: 1,
      droppedSamples: ["# Directory Update Log"],
      firstForeign: "# Directory Update Log",
      leftAlone: true,
    });

    const laterTitle = [
      "# Change log",
      "",
      "## 2026-06-22",
      "",
      "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
      "",
      "# Before the migration",
      "",
      "## 2026-06-20",
      "",
      "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR",
      "",
    ].join("\n");
    const later = generateLogWithStats(COMMITS.slice(0, 2), { ...DATED, existing: laterTitle });
    expect(later.bytes).toBe(laterTitle);
    expect(later.stats).toEqual({
      added: 0,
      carriedForward: 0,
      dropped: 1,
      droppedSamples: ["# Before the migration"],
      firstForeign: "# Before the migration",
      leftAlone: true,
    });

    const repeatedTitle = dated.replace("# Change log\n", "# Change log\n# Change log\n");
    const repeated = generateLogWithStats(COMMITS, { ...DATED, existing: repeatedTitle });
    expect(repeated.bytes).toBe(repeatedTitle);
    expect(repeated.stats.leftAlone).toBe(true);
    expect(repeated.stats.dropped).toBe(1);
    expect(repeated.stats.firstForeign).toBe("# Change log");
  });

  test("note 1: firstForeign is the first foreign line by its place in the file", () => {
    const undatableLine = "- 2026-06-22T09:30:00 noinst1 `docs/stories` No instant";
    const undatableBeforeProse = [
      "# Change log",
      "",
      "## 2026-06-22",
      "",
      undatableLine,
      "Hand-written prose.",
      "",
    ].join("\n");
    const undatable = generateLogWithStats([], { ...DATED, existing: undatableBeforeProse });
    expect(undatable.bytes).toBe(undatableBeforeProse);
    expect(undatable.stats).toEqual({
      added: 0,
      carriedForward: 1,
      dropped: 2,
      droppedSamples: [undatableLine, "Hand-written prose."],
      firstForeign: undatableLine,
      leftAlone: true,
    });

    const emptyDateBeforeProse = [
      "# Change log",
      "",
      "## 2026-06-22",
      "",
      "Prose under an empty date heading.",
      "",
    ].join("\n");
    const emptyDate = generateLogWithStats([], { ...DATED, existing: emptyDateBeforeProse });
    expect(emptyDate.bytes).toBe(emptyDateBeforeProse);
    expect(emptyDate.stats).toEqual({
      added: 0,
      carriedForward: 0,
      dropped: 2,
      droppedSamples: ["## 2026-06-22", "Prose under an empty date heading."],
      firstForeign: "## 2026-06-22",
      leftAlone: true,
    });
  });

  test("note 2: an undatable commit without an existing log is dropped and the others are written", () => {
    const undatable: GitCommit = {
      hash: "bad0001",
      timestamp: "2026-06-22T11:00:00",
      subject: "Undatable commit",
      files: ["docs/adr/new.md"],
    };
    const undatableLine = "- 2026-06-22T11:00:00 bad0001 `docs/adr` Undatable commit";
    const fresh = generateLogWithStats([...COMMITS, undatable], DATED);
    expect(fresh.bytes).toBe(DATED_OUTPUT);
    expect(fresh.stats.leftAlone).toBeUndefined();
    expect(fresh.stats.converted).toBeUndefined();
    expect(fresh.stats.dropped).toBe(1);
    expect(fresh.stats.droppedSamples).toEqual([undatableLine]);
    expect(fresh.stats.firstForeign).toBeUndefined();

    // A clean committed log does not hold the undatable commit, so it is not frozen and no line is named.
    const clean = generateLogWithStats([...COMMITS, undatable], { ...DATED, existing: DATED_OUTPUT });
    expect(clean.bytes).toBe(DATED_OUTPUT);
    expect(clean.stats.leftAlone).toBeUndefined();
    expect(clean.stats.firstForeign).toBeUndefined();

    const onlyUndatable = generateLogWithStats([undatable], DATED);
    expect(onlyUndatable.bytes).toBe("# Change log\n");
    expect(onlyUndatable.bytes).not.toBe("");
    expect(onlyUndatable.stats.leftAlone).toBeUndefined();
    expect(onlyUndatable.stats.dropped).toBe(1);

    const emptyExisting = generateLogWithStats([...COMMITS, undatable], { ...DATED, existing: "" });
    expect(emptyExisting.bytes).toBe(DATED_OUTPUT);
    expect(emptyExisting.stats.leftAlone).toBeUndefined();
    expect(emptyExisting.stats.dropped).toBe(1);
  });

  test("note 4: a carried commit in two folders keeps both entries in 0.3 and one in 0.2", () => {
    const twoFolders = [
      "# Change log",
      "",
      "## docs/adr",
      "",
      "- 2026-06-01T10:00:00Z olddup1 Shared commit",
      "",
      "## docs/stories",
      "",
      "- 2026-06-01T10:00:00Z olddup1 Shared commit",
      "",
    ].join("\n");

    const dated = generateLogWithStats([], { ...DATED, existing: twoFolders });
    expect(dated.bytes).toBe(
      [
        "# Change log",
        "",
        "## 2026-06-01",
        "",
        "- 2026-06-01T10:00:00Z olddup1 `docs/adr` Shared commit",
        "- 2026-06-01T10:00:00Z olddup1 `docs/stories` Shared commit",
        "",
      ].join("\n"),
    );
    expect(dated.stats).toEqual({
      added: 0,
      carriedForward: 2,
      dropped: 0,
      droppedSamples: [],
      converted: true,
    });

    const again = generateLogWithStats([], { ...DATED, existing: dated.bytes });
    expect(again.bytes).toBe(dated.bytes);
    expect(again.stats).toEqual({
      added: 0,
      carriedForward: 2,
      dropped: 0,
      droppedSamples: [],
    });

    // 0.1/0.2 keep their existing rule: the second folder's duplicate entry is not carried.
    const folder = generateLogWithStats([], { existing: twoFolders });
    expect(folder.bytes).toBe(
      ["# Change log", "", "## docs/adr", "", "- 2026-06-01T10:00:00Z olddup1 Shared commit", ""].join("\n"),
    );
    expect(folder.stats).toEqual({
      added: 0,
      carriedForward: 1,
      dropped: 0,
      droppedSamples: [],
    });
  });

  /** Expect the log to be returned untouched, naming `line` as the first one lore did not write. */
  function expectLeftAlone(commits: readonly GitCommit[], existing: string, line: string): void {
    const result = generateLogWithStats(commits, { ...DATED, existing });
    expect(result.bytes).toBe(existing);
    expect(result.stats.leftAlone).toBe(true);
    expect(result.stats.firstForeign).toBe(line);
  }

  test("B1: an empty folder heading is foreign", () => {
    for (const heading of ["## docs", "## docs/ideas for later"]) {
      expectLeftAlone(COMMITS, `${DATED_OUTPUT}\n${heading}\n`, heading);
      expectLeftAlone(COMMITS, DATED_OUTPUT.replace("## 2026-06-20", `${heading}\n\n## 2026-06-20`), heading);
    }
    // The empty heading is named, not the prose below it.
    expectLeftAlone(COMMITS, `${DATED_OUTPUT}\n## docs/x\n\nProse.\n`, "## docs/x");
  });

  test("B3: the order is total, so a second run gives the same bytes", () => {
    const adr = ["## docs/adr", "- 2026-06-01T10:00:00Z old1 Shared"];
    const stories = ["## docs/stories", "- 2026-06-01T10:00:00Z old1 Shared", "- 2026-06-02T10:00:00Z new1 Edit"];
    const expected = [
      "# Change log",
      "",
      "## 2026-06-02",
      "",
      "- 2026-06-02T10:00:00Z new1 `docs/stories` Edit",
      "",
      "## 2026-06-01",
      "",
      "- 2026-06-01T10:00:00Z old1 `docs/adr` Shared",
      "- 2026-06-01T10:00:00Z old1 `docs/stories` Shared",
      "",
    ].join("\n");
    for (const sections of [
      [adr, stories],
      [stories, adr],
    ]) {
      const existing = `${sections.flat().join("\n")}\n`;
      const first = generateLog([], { ...DATED, existing: `# Change log\n${existing}` });
      expect(first).toBe(expected);
      expect(generateLog([], { ...DATED, existing: first })).toBe(expected);
    }
  });

  test("B4: a dated line under a folder heading is ambiguous and leaves the log alone", () => {
    const line = "- 2026-06-01T10:00:00Z old1 `docs/adr` moved to archive";
    expectLeftAlone([], `# Change log\n\n## docs/stories\n\n${line}\n`, line);
  });

  test("B5: a known commit's line must equal what lore writes for it", () => {
    const appended = DATED_OUTPUT.replace("Add ADR", "Add ADR (rolled back Friday)");
    expectLeftAlone(COMMITS, appended, "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR (rolled back Friday)");

    const moved = DATED_OUTPUT.replace("`docs/adr`", "`docs/other`");
    expectLeftAlone(COMMITS, moved, "- 2026-06-20T10:00:00Z aaa1111 `docs/other` Add ADR");

    const old = generateLog(COMMITS).replace("Add ADR", "Add ADR, reworded");
    expectLeftAlone(COMMITS, old, "- 2026-06-20T10:00:00Z aaa1111 Add ADR, reworded");

    // The subject form published before LCLI-316, without the code span, is still lore's own.
    const commit: GitCommit = {
      hash: "mdx0001",
      timestamp: "2026-06-20T10:00:00Z",
      subject: "Handle <Foo>",
      files: ["docs/adr/x.md"],
    };
    const raw = "# Change log\n\n## docs/adr\n\n- 2026-06-20T10:00:00Z mdx0001 Handle <Foo>\n";
    const converted = generateLogWithStats([commit], { ...DATED, existing: raw });
    expect(converted.stats.leftAlone).toBeUndefined();
    expect(converted.bytes).toContain("`docs/adr` ` Handle <Foo> `");
  });

  test("B5: two carried entries that differ only in subject leave the log alone", () => {
    const second = "- 2026-06-01T10:00:00Z old1 Second subject";
    const existing = `# Change log\n\n## docs/adr\n\n- 2026-06-01T10:00:00Z old1 First subject\n${second}\n`;
    expectLeftAlone([], existing, second);
  });

  /** The entry lines of a dated log, in file order. */
  // A git checkout on Windows (`core.autocrlf=true`) hands back CRLF, and the log keeps it.
  const entryLines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.startsWith("- "));

  test("C1: the folder a line records is kept, whichever clone wrote it", () => {
    const base = { hash: "aaa1111", timestamp: "2026-06-20T10:00:00Z", subject: "Move ADR" };
    // One commit as four clones list it: in full with and without `diff.renames`, and at the edge of
    // a shallow clone, where git lists the whole tree. The last one also removed a folder's only file.
    const views: readonly GitCommit[] = [
      { ...base, files: ["docs/adr/0001.md"] },
      { ...base, files: ["docs/adr/0001.md", "docs/old/0001.md"] },
      { ...base, files: ["docs/adr/0001.md", "docs/index.md", "docs/stories/one.md"] },
    ];
    for (const writer of views) {
      const written = generateLog([writer], DATED);
      for (const reader of views) {
        const result = generateLogWithStats([reader], { ...DATED, existing: written });
        expect(result.stats.leftAlone).toBeUndefined();
        expect(result.bytes).toBe(written);
      }
    }
  });

  test("C2: an old line of a known commit converts although its subject starts with a folder", () => {
    const subject = "`docs/adr` moved to archive";
    const commit: GitCommit = {
      hash: "aaa1111",
      timestamp: "2026-06-20T10:00:00Z",
      subject,
      files: ["docs/stories/one.md"],
    };
    const old = `# Change log\n\n## docs/stories\n\n- 2026-06-20T10:00:00Z aaa1111 ${subject}\n`;
    expect(generateLog([commit])).toBe(old);
    const converted = generateLogWithStats([commit], { ...DATED, existing: old });
    expect(converted.stats.converted).toBe(true);
    expect(entryLines(converted.bytes)).toEqual([`- 2026-06-20T10:00:00Z aaa1111 \`docs/stories\` ${subject}`]);
    expect(generateLog([commit], { ...DATED, existing: converted.bytes })).toBe(converted.bytes);

    // Git's subject also shows the other reading: a dated line under an old folder heading, which a
    // union merge can leave there. The heading must still be one lore writes.
    const dated = "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR";
    const underFolder = `# Change log\n\n## docs/stories\n\n${dated}\n`;
    expect(generateLog(COMMITS, { ...DATED, existing: underFolder })).toBe(DATED_OUTPUT);
    const ownHeading = underFolder.replace("## docs/stories", "## docs/ideas for later");
    expectLeftAlone(COMMITS, ownHeading, "## docs/ideas for later");
  });

  test("D1: lore's own line is lore's wherever it stands, and a person's line is not", () => {
    const line = "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR";
    const moved = DATED_OUTPUT.replace(`\n${line}\n`, "").replace("## 2026-06-22\n\n", `## 2026-06-22\n\n${line}\n`);
    expect(moved.indexOf(line)).toBeLessThan(moved.indexOf("bbb2222"));
    // Also for a commit git does not know, and with the empty heading the line came from.
    for (const commits of [COMMITS, []]) {
      const result = generateLogWithStats(commits, { ...DATED, existing: moved });
      expect(result.stats.leftAlone).toBeUndefined();
      expect(result.bytes).toBe(DATED_OUTPUT);
    }

    // A date that only a heading names would be lost, so that heading is a person's.
    const ownDate = DATED_OUTPUT.replace("## 2026-06-20", "## 2026-07-01");
    expectLeftAlone(COMMITS, ownDate, "## 2026-07-01");

    for (const own of [
      "- Released to customers",
      "- 2026-06-22 we released to customers",
      "- 2026-06-22T12:00:00Z released to customers",
      "- 2026-06-20T10:00:00Z aaa1111 Add ADR (rolled back Friday)",
      `${line} (rolled back Friday)`,
      ` ${line}`,
    ]) {
      const edited = DATED_OUTPUT.replace("## 2026-06-22\n\n", `## 2026-06-22\n\n${own}\n`);
      expectLeftAlone(COMMITS, edited, own);
    }
  });

  test("D1: an old line under a date converts only when its folder is known", () => {
    const oldLine = "- 2026-06-20T10:00:00Z aaa1111 Add ADR";
    const existing = DATED_OUTPUT.replace("- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR", oldLine);
    const converted = generateLogWithStats(COMMITS, { ...DATED, existing });
    expect(converted.stats.converted).toBe(true);
    expect(converted.bytes).toBe(DATED_OUTPUT);
    // Git does not know the commit, and no other line names its folder.
    expectLeftAlone(COMMITS.slice(1), existing, oldLine);
    // The other branch's line for the same commit names it.
    const both = `${DATED_OUTPUT}${oldLine}\n`;
    expect(generateLog(COMMITS.slice(1), { ...DATED, existing: both })).toBe(DATED_OUTPUT);
  });

  test("D1: a mix of both forms converts although git knows none of its commits", () => {
    // A dated line that a merge left in an old folder section.
    const dated = "- 2026-06-20T10:00:00Z old1 `docs/adr` Add ADR";
    const own = "- 2026-06-21T10:00:00Z old2 Add story";
    const mixed = `# Change log\n\n## 2026-06-20\n\n## docs/stories\n\n${own}\n${dated}\n`;
    const converted = generateLogWithStats([], { ...DATED, existing: mixed });
    expect(converted.stats.converted).toBe(true);
    expect(entryLines(converted.bytes)).toEqual(["- 2026-06-21T10:00:00Z old2 `docs/stories` Add story", dated]);

    // An old line whose subject starts with a folder, beside the dated line of the same commit.
    const oldLine = "- 2026-06-20T10:00:00Z old1 `docs/adr` moved";
    const twin = "- 2026-06-20T10:00:00Z old1 `docs/stories` `docs/adr` moved";
    for (const heading of ["", "\n## docs/stories\n\n"]) {
      const both = `# Change log\n\n## 2026-06-20\n\n${twin}\n${heading}${oldLine}\n`;
      expect(entryLines(generateLog([], { ...DATED, existing: both }))).toEqual([twin]);
    }
  });

  test("C3: a user's folder heading is never lost", () => {
    const heading = "## docs/decisions we regret";
    const line = "- 2026-06-20T10:00:00Z aaa1111 Add ADR";
    const existing = `# Change log\n\n${heading}\n\n${line}\n`;
    expectLeftAlone(COMMITS, existing, line);

    // Also when the commit's own folder is the root, which holds every other folder.
    const wide: GitCommit = { ...(COMMITS[0] as GitCommit), files: ["docs/index.md", "docs/adr/0001.md"] };
    expectLeftAlone([wide], existing, line);
    expectLeftAlone([wide], existing.replace(heading, "## docs/adr/regret"), line);

    // Where git shows only a part of the history the heading cannot be judged, and its text is kept.
    const partial = `${existing}\n## docs/adr\n\n- 2026-06-01T10:00:00Z old1 Out of sight\n`;
    const kept = generateLogWithStats(COMMITS, { ...DATED, existing: partial });
    expect(kept.stats.leftAlone).toBeUndefined();
    expect(kept.bytes).toContain("- 2026-06-20T10:00:00Z aaa1111 `docs/decisions we regret` Add ADR\n");
  });

  /** Run `body` with a new repository and a way to clone it, and remove everything afterwards. */
  function withRepository(body: (origin: string, clone: (name: string, ...args: string[]) => string) => void): void {
    const base = mkdtempSync(join(tmpdir(), "octx954-log-"));
    try {
      const origin = join(base, "origin");
      mkdirSync(origin);
      gitRun(origin, ["init", "-q"]);
      for (const [key, value] of [
        ["user.name", "lore test"],
        ["user.email", "lore-test@example.com"],
        ["commit.gpgsign", "false"],
        ["diff.renames", "true"],
        ["core.autocrlf", "false"],
      ] as const) {
        gitRun(origin, ["config", key, value]);
      }
      body(origin, (name, ...args) => {
        const target = join(base, name);
        // Git ignores `--depth` for a plain local path, but not for its file URL.
        gitRun(base, ["-c", "core.autocrlf=false", "clone", "-q", ...args, pathToFileURL(origin).href, target]);
        gitRun(target, ["config", "core.autocrlf", "false"]);
        return target;
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  function commitFile(root: string, path: string, text: string, subject: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    gitRun(root, ["add", "-A"]);
    gitRun(root, ["commit", "-q", "-m", subject]);
  }

  const historyOf = (root: string): readonly GitCommit[] =>
    realGitAdapter(root).history({ to: resolveHeadSha(root) as string }, "docs");

  /** A dated sync in `root`, which must be able to write the log. */
  function datedSync(root: string, existing?: string): LogRegeneration {
    const result = generateLogWithStats(historyOf(root), { ...DATED, existing });
    expect(result.stats.firstForeign).toBeUndefined();
    expect(result.stats.leftAlone).toBeUndefined();
    expect(result.stats.dropped).toBe(0);
    return result;
  }

  test("the life of one log through real clones: full, shallow, converted, and another person's", () => {
    withRepository((origin, clone) => {
      commitFile(origin, "docs/adr/0001.md", "one\n", "Add ADR");
      commitFile(origin, "docs/stories/one.md", "a story\nof some\nlines\n", "Add story");
      commitFile(origin, "docs/adr/0001.md", "two\n", "Handle <Foo>");
      commitFile(origin, "docs/stories/one.md", "a story\nof more\nlines\n", "`docs/adr` moved to archive");
      mkdirSync(join(origin, "docs/archive"));
      gitRun(origin, ["mv", "docs/stories/one.md", "docs/archive/one.md"]);
      gitRun(origin, ["commit", "-q", "-m", "Archive the story"]);

      // 1. A full clone writes the 0.2 log.
      const old = generateLog(historyOf(origin));
      commitFile(origin, "docs/log.md", old, "Sync the log");
      commitFile(origin, "docs/adr/0001.md", "three\n", "Edit the ADR");

      // 2. CI syncs in a shallow clone, where the one visible commit touches the whole tree.
      const ci = clone("ci", "--depth", "1");
      expect(historyOf(ci).map((commit) => [commit.subject, commit.files.length])).toEqual([["Edit the ADR", 3]]);
      const fromCi = generateLog(historyOf(ci), { existing: old });
      expect(fromCi).toMatch(/## docs\n\n- \S+ \S+ Edit the ADR\n/);
      commitFile(origin, "docs/log.md", fromCi, "Sync the log in CI");

      // 3. The bundle moves to 0.3 and a full clone converts the log.
      const converted = datedSync(origin, fromCi);
      expect(converted.stats.converted).toBe(true);
      const withoutId = (text: string): string[] =>
        entryLines(text)
          .map((line) => line.replace(/^- \S+ \S+ /, ""))
          .sort();
      const convertedEntries = [
        "`docs/adr` Add ADR",
        "`docs/adr` ` Handle <Foo> `",
        "`docs/archive` Archive the story",
        "`docs/stories` Add story",
        "`docs/stories` `docs/adr` moved to archive",
        "`docs` Edit the ADR",
      ].sort();
      expect(withoutId(converted.bytes)).toEqual(convertedEntries);
      commitFile(origin, "docs/log.md", converted.bytes, "Convert the log");
      commitFile(origin, "docs/archive/one.md", "changed\n", "Edit the archived story");

      // 4. CI syncs again, and adds only the commit it sees.
      const ciAgain = clone("ci-again", "--depth", "1");
      const second = datedSync(ciAgain, converted.bytes);
      expect(second.stats.added).toBe(1);
      expect(withoutId(second.bytes)).toEqual([...convertedEntries, "`docs` Edit the archived story"].sort());

      // 5. Everybody after that writes the same bytes, whatever git tells them about the files.
      const other = clone("other");
      gitRun(other, ["config", "diff.renames", "false"]);
      expect(historyOf(other).find((commit) => commit.subject === "Archive the story")?.files.length).toBe(2);
      for (const root of [origin, other, ciAgain, clone("deeper", "--depth", "4")]) {
        expect(datedSync(root, second.bytes).bytes).toBe(second.bytes);
      }

      // At the edge of a shallow clone a commit of the log alone also lists the whole tree. Its entry is
      // written once, and a full clone, which gives that commit no folder, keeps it.
      const logOnly = datedSync(clone("log-only", "--depth", "3"), second.bytes);
      expect(withoutId(logOnly.bytes)).toEqual([...withoutId(second.bytes), "`docs` Sync the log in CI"].sort());
      expect(datedSync(origin, logOnly.bytes).bytes).toBe(logOnly.bytes);

      // The other way round: a log first written without rename detection stays writable with it.
      const unrenamed = datedSync(other).bytes;
      expect(withoutId(unrenamed)).toContain("`docs` Archive the story");
      expect(datedSync(origin, unrenamed).bytes).toBe(unrenamed);
      expect(datedSync(ciAgain, unrenamed).bytes).toBe(unrenamed);
    });
  });

  test("a commit that removed a folder stays writable, although no clone's folder holds the other's", () => {
    withRepository((origin, clone) => {
      commitFile(origin, "docs/adr/old.md", "old\n", "Add ADR");
      commitFile(origin, "docs/stories/one.md", "one\n", "Add story");
      rmSync(join(origin, "docs/adr"), { recursive: true });
      commitFile(origin, "README.md", "readme\n", "Remove ADR");
      const shallow = clone("shallow", "--depth", "1");

      const full = datedSync(origin).bytes;
      expect(full).toContain("`docs/adr` Remove ADR");
      expect(datedSync(shallow, full).bytes).toBe(full);

      const edge = datedSync(shallow).bytes;
      expect(edge).toContain("`docs/stories` Remove ADR");
      const completed = datedSync(origin, edge).bytes;
      expect(completed).toContain("`docs/stories` Remove ADR");
      expect(entryLines(completed).length).toBe(3);
      expect(datedSync(shallow, completed).bytes).toBe(completed);
    });
  });

  /** Commit `texts` (path to content) on top of what is checked out. */
  function commitAll(root: string, texts: Readonly<Record<string, string>>, subject: string, date?: string): void {
    for (const [path, text] of Object.entries(texts)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    gitRun(root, ["add", "-A"]);
    const env = date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const made = Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", subject], {
      cwd: root,
      env: { ...process.env, ...env },
    });
    expect(made.exitCode).toBe(0);
  }

  /** Merge `theirs` into `ours` with git, and return the merged log. */
  function mergedLog(root: string, ours: string, theirs: string): string {
    gitRun(root, ["checkout", "-q", "-B", "merged", ours]);
    gitRun(root, ["merge", "-q", "--no-edit", theirs]);
    return readFileSync(join(root, "docs/log.md"), "utf8");
  }

  type Format = "folder" | "dated";
  /** A commit of one new page: its day in June 2026 and its folder. */
  type Page = readonly [day: number, folder: string];
  interface Scenario {
    readonly name: string;
    /** The format the common ancestor's log, and then each branch's sync, is written in. */
    readonly formats: readonly [base: Format, a: Format, b: Format];
    readonly base: readonly Page[];
    /** Commits both branches have and the ancestor's log does not. */
    readonly shared?: readonly Page[];
    readonly a: readonly Page[];
    readonly b: readonly Page[];
  }
  const ADR = "docs/adr";
  const STORIES = "docs/stories";
  const scenarios: readonly Scenario[] = [
    {
      name: "both add the same newest day",
      formats: ["dated", "dated", "dated"],
      base: [[22, ADR]],
      a: [[24, ADR]],
      b: [[24, STORIES]],
    },
    {
      name: "both add the same newest day and one adds an older day",
      formats: ["dated", "dated", "dated"],
      base: [[22, ADR]],
      a: [
        [23, ADR],
        [24, ADR],
      ],
      b: [[24, STORIES]],
    },
    {
      name: "each adds a day of its own",
      formats: ["dated", "dated", "dated"],
      base: [[22, ADR]],
      a: [[23, ADR]],
      b: [[24, STORIES]],
    },
    {
      name: "both add the same commit",
      formats: ["dated", "dated", "dated"],
      base: [[22, ADR]],
      shared: [[23, ADR]],
      a: [[24, STORIES]],
      b: [[23, STORIES]],
    },
    {
      name: "one converts while the other syncs in the old form",
      formats: ["folder", "dated", "folder"],
      base: [
        [21, ADR],
        [22, STORIES],
      ],
      a: [[23, ADR]],
      b: [
        [23, ADR],
        [24, "docs/zeta"],
      ],
    },
    {
      name: "both convert",
      formats: ["folder", "dated", "dated"],
      base: [
        [21, ADR],
        [22, STORIES],
      ],
      a: [[24, ADR]],
      b: [
        [23, STORIES],
        [24, STORIES],
      ],
    },
    {
      name: "both sync in the old form and the first sync afterwards converts",
      formats: ["folder", "folder", "folder"],
      base: [[21, STORIES]],
      a: [[23, ADR]],
      b: [[24, "docs/guides"]],
    },
  ];

  test.each(
    scenarios.map((scenario) => [scenario.name, scenario] as const),
  )("D1: union merge: %s", (_name, scenario) => {
    withRepository((origin) => {
      let count = 0;
      const wanted: string[] = [];
      const addPages = (pages: readonly Page[]): void => {
        for (const [day, folder] of pages) {
          count += 1;
          const subject = `Page ${count}`;
          const date = `2026-06-${day}T10:${String(count).padStart(2, "0")}:00+00:00`;
          commitAll(origin, { [`${folder}/page-${count}.md`]: subject }, subject, date);
          wanted.push(`\`${folder}\` ${subject}`);
        }
      };
      const sync = (format: Format, existing: string | undefined): string => {
        const text =
          format === "dated" ? datedSync(origin, existing).bytes : generateLog(historyOf(origin), { existing });
        commitAll(origin, { "docs/log.md": text }, "Sync the log");
        return text;
      };
      commitAll(origin, { ".gitattributes": "docs/log.md merge=union\n" }, "Set the merge attribute");
      addPages(scenario.base);
      const log = sync(scenario.formats[0], undefined);
      addPages(scenario.shared ?? []);
      gitRun(origin, ["branch", "start"]);
      for (const [branch, pages, format] of [
        ["a", scenario.a, scenario.formats[1]],
        ["b", scenario.b, scenario.formats[2]],
      ] as const) {
        gitRun(origin, ["checkout", "-q", "-b", branch, "start"]);
        addPages(pages);
        sync(format, log);
      }
      const results = [
        ["a", "b"],
        ["b", "a"],
      ].map(([ours, theirs]) => {
        const merged = mergedLog(origin, ours as string, theirs as string);
        const { bytes } = datedSync(origin, merged);
        expect(datedSync(origin, bytes).bytes).toBe(bytes);
        expect(bytes).toBe(generateLog(historyOf(origin), { ...DATED, existing: bytes }));
        const pages = entryLines(bytes).map((line) => line.replace(/^- \S+ \S+ /, ""));
        expect(pages.sort()).toEqual([...wanted].sort());
        return bytes;
      });
      expect(results[0]).toBe(results[1] as string);
    });
  });

  // Real merges of logs made from random histories. Each part has its own repository and seed.
  test.each([1, 2, 3])("D1: random union merges, part %i", (part) => {
    withRepository((origin) => {
      let state = 954 + part;
      const random = (limit: number): number => {
        state = (state * 48271) % 2147483647;
        return state % limit;
      };
      commitAll(origin, { ".gitattributes": "docs/log.md merge=union\n" }, "Set the merge attribute");
      gitRun(origin, ["branch", "start"]);
      for (let run = 0; run < 15; run += 1) {
        const someCommits = (label: string, limit: number): GitCommit[] =>
          Array.from({ length: random(limit) }, (_, index) => ({
            hash: `${label}${run}x${index}`,
            timestamp: `2026-06-2${random(5)}T1${random(10)}:00:00Z`,
            subject: ["Edit", "Handle <Foo>", "`docs/adr` moved"][random(3)] as string,
            files: [`${["docs", ADR, STORIES, "docs/guides"][random(4)]}/page.md`],
          }));
        const [base, shared, a, b] = [
          someCommits("base", 5),
          someCommits("s", 2),
          someCommits("a", 4),
          someCommits("b", 4),
        ];
        const forms = (
          [
            ["dated", "dated", "dated"],
            ["folder", "dated", "folder"],
            ["folder", "folder", "folder"],
          ] as const
        )[run % 3] as readonly [Format, Format, Format];
        const all = [...base, ...shared, ...a, ...b];
        const start = generateLog(base, { format: forms[0] });
        gitRun(origin, ["checkout", "-q", "-B", "base", "start"]);
        commitAll(origin, { "docs/log.md": start }, "Base");
        for (const [branch, own, format] of [
          ["a", a, forms[1]],
          ["b", b, forms[2]],
        ] as const) {
          gitRun(origin, ["checkout", "-q", "-B", branch, "base"]);
          commitAll(
            origin,
            { "docs/log.md": generateLog([...base, ...shared, ...own], { format, existing: start }) },
            "Sync",
          );
        }
        const expected = generateLog(all, DATED);
        const withoutFolders = (text: string): string[] =>
          [...new Set(entryLines(text).map((line) => line.replace(/^(- \S+ \S+) `[^`]+`/, "$1")))].sort();
        for (const [ours, theirs] of [
          ["a", "b"],
          ["b", "a"],
        ] as const) {
          const existing = mergedLog(origin, ours, theirs);
          const full = generateLogWithStats(all, { ...DATED, existing });
          // As after a squash merge or in a shallow clone, where git does not know the older commits.
          const unseen = generateLogWithStats([...shared, ...a, ...b], { ...DATED, existing });
          expect(full.stats.leftAlone).toBeUndefined();
          expect(generateLog(all, { ...DATED, existing: full.bytes })).toBe(full.bytes);
          if (forms[1] === "dated") {
            const inTheSameEol = existing.includes("\r\n") ? expected.replaceAll("\n", "\r\n") : expected;
            expect(full.bytes).toBe(inTheSameEol);
            expect(unseen.bytes).toBe(inTheSameEol);
          } else {
            // A union of two old logs can put a line under another folder's heading, which then names it.
            expect(withoutFolders(full.bytes)).toEqual(withoutFolders(expected));
            // Without git's subject, one that starts with a folder can be read in both forms.
            if (unseen.stats.leftAlone) {
              expect(unseen.stats.firstForeign).toEndWith(" `docs/adr` moved");
            }
          }
        }
      }
    });
  }, 60_000);

  test("property: a log is either left alone or keeps every entry, and a second run changes nothing", () => {
    const known: readonly GitCommit[] = [
      ...COMMITS,
      {
        hash: "ddd4444",
        timestamp: "2026-06-21T10:00:00Z",
        subject: "`docs/adr` moved to archive",
        files: ["docs/stories/one.md"],
      },
      { hash: "eee5555", timestamp: "2026-06-19T10:00:00Z", subject: "Handle <Foo>", files: ["docs/adr/0002.md"] },
    ];
    let state = 954;
    const random = (limit: number): number => {
      state = (state * 48271) % 2147483647;
      return state % limit;
    };
    const stamp = (day: number): string => `2026-06-${String(day).padStart(2, "0")}T10:00:00Z`;
    const foreignText = [
      "Hand-written prose.",
      "* a bullet",
      "  continuation",
      "<!-- note -->",
      "# Another title",
      "- 2026-06-22T09:00:00 noinst1 `docs/adr` No instant",
      "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR, edited",
    ];
    const foreignHeadings = ["## Notes", "## docs/empty", "## 2026-01-01", "## 2026-02-30"];
    let leftAlone = 0;
    let written = 0;
    for (let run = 0; run < 200; run += 1) {
      const wanted: string[] = [];
      const sections: string[][] = [];
      // Unedited lines of commits git knows: missing, dated, or under an old folder heading in either
      // published subject form, and in the commit's own folder or in the one a shallow clone gives it.
      for (const commit of known) {
        const id = `- ${commit.timestamp} ${commit.hash}`;
        const subject = commit.subject.includes("<") ? `\` ${commit.subject} \`` : commit.subject;
        const form = random(4);
        const folder = form > 0 && random(3) === 0 ? "docs" : dirname(commit.files[0] as string);
        const dated = `${id} \`${folder}\` ${subject}`;
        wanted.push(dated);
        if (form === 1) {
          sections.push([`## ${commit.timestamp.slice(0, 10)}`, dated]);
        } else if (form > 1) {
          sections.push([`## ${folder}`, `${id} ${form === 2 ? subject : commit.subject}`]);
        }
      }
      for (let index = random(5); index >= 0; index -= 1) {
        const day = 1 + random(4);
        const hash = `u${run}x${index}`;
        const kind = random(4);
        const subject = [`Unknown ${index}`, "` Handle <Bar> `", "`code` first", "`docs/a` first"][kind] as string;
        // The same time and hash in one or two folders.
        const folders = random(3) === 0 ? ["docs/b", "docs/a"] : ["docs/a"];
        for (const folder of folders) {
          const dated = `- ${stamp(day)} ${hash} \`${folder}\` ${subject}`;
          wanted.push(dated);
          // An unknown commit's subject that starts with a bundle folder is ambiguous in the old form.
          sections.push(
            kind === 3 || random(2) === 0
              ? [`## ${stamp(day).slice(0, 10)}`, dated]
              : [`## ${folder}`, `- ${stamp(day)} ${hash} ${subject}`],
          );
        }
      }
      sections.sort(() => random(3) - 1);
      const lines = ["# Change log", ...sections.flat()];
      const inserted = new Set<string>();
      const edited = random(2) === 1;
      for (let count = edited ? 1 + random(2) : 0; count > 0; count -= 1) {
        const text = foreignText[random(foreignText.length)] as string;
        lines.splice(random(lines.length + 1), 0, text);
        inserted.add(text);
      }
      // A heading is inserted after the other lines and only where a section ends, so it stays empty.
      for (let count = edited ? random(3) : 0; count > 0; count -= 1) {
        const ends = lines.flatMap((line, at) => (at > 0 && line.startsWith("## ") ? [at] : []));
        ends.push(lines.length);
        const text = foreignHeadings[random(foreignHeadings.length)] as string;
        lines.splice(ends[random(ends.length)] as number, 0, text);
        inserted.add(text);
      }
      const eol = random(3) === 0 ? "\r\n" : "\n";
      const existing = `${lines.join(eol)}${eol}`;
      const first = generateLogWithStats(known, { ...DATED, existing });
      if (inserted.size > 0) {
        leftAlone += 1;
        expect(first.bytes).toBe(existing);
        expect(first.stats.leftAlone).toBe(true);
        const firstForeign = first.stats.firstForeign as string;
        // A foreign line placed right after the title makes the title foreign too (the line that
        // follows it is no longer a heading lore writes), so the title at line 1 is reported first.
        if (firstForeign === "# Change log") {
          expect(inserted.has(lines[1] as string)).toBe(true);
        } else {
          expect(firstForeign).toBe(lines.find((line) => inserted.has(line)) as string);
        }
      } else {
        written += 1;
        expect(first.stats.leftAlone).toBeUndefined();
        expect(first.bytes.replaceAll(eol, "").includes("\r")).toBe(false);
        expect(first.bytes.split(eol).length).toBe(first.bytes.split("\n").length);
        expect(entryLines(first.bytes.replaceAll(eol, "\n")).sort()).toEqual(wanted.sort());
      }
      expect(generateLog(known, { ...DATED, existing: first.bytes })).toBe(first.bytes);
    }
    expect(leftAlone).toBeGreaterThan(50);
    expect(written).toBeGreaterThan(50);
  });

  test("note 7: an empty log stays a title and a title-only log gains dated entries", () => {
    expect(generateLog([], DATED)).toBe("# Change log\n");
    const untouched = generateLogWithStats([], { ...DATED, existing: "# Change log\n" });
    expect(untouched.bytes).toBe("# Change log\n");
    expect(untouched.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });

    const filled = generateLogWithStats(COMMITS, { ...DATED, existing: "# Change log\n" });
    expect(filled.bytes).toBe(DATED_OUTPUT);
    expect(filled.stats.converted).toBeUndefined();
    expect(filled.stats.leftAlone).toBeUndefined();
    expect(filled.stats.added).toBe(3);
    expect(filled.stats.dropped).toBe(0);

    const emptyExisting = generateLogWithStats(COMMITS, { ...DATED, existing: "" });
    expect(emptyExisting.bytes).toBe(DATED_OUTPUT);
    expect(emptyExisting.stats.leftAlone).toBeUndefined();
    expect(emptyExisting.stats.dropped).toBe(0);
  });

  test("note 7: a half-dated log converts to one dated whole", () => {
    const half = [
      "# Change log",
      "",
      "## 2026-06-20",
      "",
      "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR",
      "",
      "## docs/stories",
      "",
      "- 2026-06-22T09:00:00Z ccc3333 Earlier story edit",
      "",
    ].join("\n");
    const converted = generateLogWithStats([COMMITS[1] as GitCommit], { ...DATED, existing: half });
    expect(converted.bytes).toBe(DATED_OUTPUT);
    expect(converted.stats).toEqual({
      added: 1,
      carriedForward: 2,
      dropped: 0,
      droppedSamples: [],
      converted: true,
    });
  });

  test("note 7: entries group by their own local date across time zones", () => {
    const zoned: readonly GitCommit[] = [
      { hash: "z000001", timestamp: "2026-06-20T23:30:00-06:00", subject: "Late local", files: ["docs/a/x.md"] },
      { hash: "z000002", timestamp: "2026-06-21T05:30:00Z", subject: "Same instant UTC", files: ["docs/a/x.md"] },
    ];
    const expected = [
      "# Change log",
      "",
      "## 2026-06-21",
      "",
      "- 2026-06-21T05:30:00Z z000002 `docs/a` Same instant UTC",
      "",
      "## 2026-06-20",
      "",
      "- 2026-06-20T23:30:00-06:00 z000001 `docs/a` Late local",
      "",
    ].join("\n");
    expect(generateLog(zoned, DATED)).toBe(expected);
    const second = generateLogWithStats(zoned, { ...DATED, existing: expected });
    expect(second.bytes).toBe(expected);
    expect(second.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });
  });

  test("note 7: backtick, # and %60 round-trip through folders and subjects", () => {
    const commits: readonly GitCommit[] = [
      {
        hash: "bt00001",
        timestamp: "2026-06-21T10:00:00Z",
        subject: "Rename `old` and keep #12",
        files: ["docs/ti`ck/a.md"],
      },
      {
        hash: "pc00001",
        timestamp: "2026-06-20T10:00:00Z",
        subject: "Keep %60 literal",
        files: ["docs/pct%60dir/b.md"],
      },
    ];
    const expected = [
      "# Change log",
      "",
      "## 2026-06-21",
      "",
      "- 2026-06-21T10:00:00Z bt00001 `docs/ti%60ck` Rename `old` and keep #12",
      "",
      "## 2026-06-20",
      "",
      "- 2026-06-20T10:00:00Z pc00001 `docs/pct%2560dir` Keep %60 literal",
      "",
    ].join("\n");
    expect(generateLog(commits, DATED)).toBe(expected);
    const second = generateLogWithStats(commits, { ...DATED, existing: expected });
    expect(second.bytes).toBe(expected);
    expect(second.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });
  });

  test("note 7: a second run with a new commit adds exactly that entry", () => {
    const first = generateLogWithStats(COMMITS, DATED);
    const next: GitCommit = {
      hash: "ddd4444",
      timestamp: "2026-06-23T08:00:00Z",
      subject: "Newest story",
      files: ["docs/stories/two.md"],
    };
    const expected = [
      "# Change log",
      "",
      "## 2026-06-23",
      "",
      "- 2026-06-23T08:00:00Z ddd4444 `docs/stories` Newest story",
      "",
      "## 2026-06-22",
      "",
      "- 2026-06-22T11:00:00Z bbb2222 `docs/stories` Add story",
      "- 2026-06-22T09:00:00Z ccc3333 `docs/stories` Earlier story edit",
      "",
      "## 2026-06-20",
      "",
      "- 2026-06-20T10:00:00Z aaa1111 `docs/adr` Add ADR",
      "",
    ].join("\n");
    const second = generateLogWithStats([...COMMITS, next], { ...DATED, existing: first.bytes });
    expect(second.bytes).toBe(expected);
    expect(second.stats).toEqual({
      added: 1,
      carriedForward: 0,
      dropped: 0,
      droppedSamples: [],
    });
    const third = generateLogWithStats([...COMMITS, next], { ...DATED, existing: second.bytes });
    expect(third.bytes).toBe(expected);
    expect(third.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });
  });

  test("note 7: a second CRLF run keeps CRLF and changes nothing", () => {
    const oldCrlf = generateLog(COMMITS).replace(/\n/g, "\r\n");
    const expected = DATED_OUTPUT.replace(/\n/g, "\r\n");
    const converted = generateLogWithStats(COMMITS, { ...DATED, existing: oldCrlf });
    expect(converted.bytes).toBe(expected);
    expect(converted.stats.converted).toBe(true);
    const again = generateLogWithStats(COMMITS, { ...DATED, existing: converted.bytes });
    expect(again.bytes).toBe(expected);
    expect(again.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });
  });

  test("a log with mixed line endings keeps every entry and comes out with one kind", () => {
    const mixed = (text: string, odd: number): string =>
      text
        .split("\n")
        .map((line, index, all) => (index === all.length - 1 ? line : `${line}${index % 2 === odd ? "\r\n" : "\n"}`))
        .join("");
    const expected = DATED_OUTPUT.replace(/\n/g, "\r\n");
    for (const odd of [0, 1]) {
      for (const old of [generateLog(COMMITS), DATED_OUTPUT]) {
        const existing = mixed(old, odd);
        expect(existing).toMatch(/[^\r]\n/);
        expect(existing).toContain("\r\n");
        const first = generateLogWithStats(COMMITS, { ...DATED, existing });
        expect(first.stats.leftAlone).toBeUndefined();
        expect(first.bytes).toBe(expected);
        // Git may no longer know the commits: the lines themselves have to be enough.
        expect(generateLog([], { ...DATED, existing: first.bytes })).toBe(expected);
        expect(generateLog(COMMITS, { ...DATED, existing: first.bytes })).toBe(expected);
      }
    }
  });

  /** Write a log for `root`'s current history, transform it, commit it, and return the bytes. */
  function commitMixedLog(
    root: string,
    format: "dated" | "folder",
    existing: string | undefined,
    crlf: boolean,
    transform: (text: string) => string = (text) => text,
  ): string {
    const text =
      format === "dated"
        ? datedSync(root, existing).bytes
        : generateLog(historyOf(root), existing === undefined ? undefined : { existing });
    const transformed = transform(text);
    const bytes = crlf ? transformed.replace(/\r?\n/g, "\r\n") : transformed.replace(/\r?\n/g, "\n");
    commitAll(root, { "docs/log.md": bytes }, "Sync the log");
    return bytes;
  }

  test.each([
    "dated",
    "folder",
  ] as const)("mixed line endings: a union merge of %s logs becomes one dated log", (format) => {
    withRepository((origin) => {
      commitAll(origin, { ".gitattributes": "docs/log.md merge=union\n" }, "Set the merge attribute");
      commitAll(origin, { "docs/adr/0001.md": "adr\n" }, "Add ADR", "2026-06-21T10:00:00Z");
      const base = commitMixedLog(origin, format, undefined, false);
      gitRun(origin, ["branch", "start"]);
      for (const [branch, folder, subject, date] of [
        ["a", "docs/stories", "Add story", "2026-06-23T10:00:00Z"],
        ["b", "docs/guides", "Add guide", "2026-06-24T10:00:00Z"],
      ] as const) {
        gitRun(origin, ["checkout", "-q", "-b", branch, "start"]);
        commitAll(origin, { [`${folder}/one.md`]: `${subject}\n` }, subject, date);
        commitMixedLog(origin, format, base, branch === "b");
      }
      const results: string[] = [];
      for (const [ours, theirs] of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        const merged = mergedLog(origin, ours, theirs);
        // The union merge really kept a CRLF copy and an LF copy, so the title and entries stand twice.
        expect(merged).toContain("\r\n");
        expect(merged.replaceAll("\r\n", "").includes("\n")).toBe(true);
        expect(merged.split("# Change log").length - 1).toBe(2);
        const first = datedSync(origin, merged);
        expect(first.stats.converted).toBe(format === "folder" ? true : undefined);
        const canonical = generateLog(historyOf(origin), DATED).replace(/\n/g, "\r\n");
        expect(first.bytes).toBe(canonical);
        expect(first.bytes.split("# Change log").length - 1).toBe(1);
        const lines = entryLines(first.bytes);
        expect(lines).toHaveLength(3);
        expect(new Set(lines).size).toBe(3);
        const headings = first.bytes
          .replaceAll("\r\n", "\n")
          .split("\n")
          .filter((line) => line.startsWith("## "));
        expect(headings).toEqual(["## 2026-06-24", "## 2026-06-23", "## 2026-06-21"]);
        expect(first.bytes.replaceAll("\r\n", "").includes("\n")).toBe(false);
        expect(first.bytes.replaceAll("\r\n", "").includes("\r")).toBe(false);
        expect(datedSync(origin, first.bytes).bytes).toBe(first.bytes);
        results.push(first.bytes);
      }
      expect(results[0]).toBe(results[1] as string);
    });
  });

  test("mixed line endings: a foreign line leaves the merged log byte for byte, counted per occurrence", () => {
    withRepository((origin) => {
      commitAll(origin, { ".gitattributes": "docs/log.md merge=union\n" }, "Set the merge attribute");
      commitAll(origin, { "docs/adr/0001.md": "adr\n" }, "Add ADR", "2026-06-21T10:00:00Z");
      const base = commitMixedLog(origin, "dated", undefined, false);
      gitRun(origin, ["branch", "start"]);
      for (const [branch, folder, subject, date, crlf] of [
        ["a", "docs/stories", "Add story", "2026-06-23T10:00:00Z", false],
        ["b", "docs/guides", "Add guide", "2026-06-24T10:00:00Z", true],
      ] as const) {
        gitRun(origin, ["checkout", "-q", "-b", branch, "start"]);
        commitAll(origin, { [`${folder}/one.md`]: `${subject}\n` }, subject, date);
        commitMixedLog(origin, "dated", base, crlf, (text) => `${text}A person wrote this.\n`);
      }
      for (const [ours, theirs] of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        const merged = mergedLog(origin, ours, theirs);
        expect(merged).toContain("\r\n");
        expect(merged.replaceAll("\r\n", "").includes("\n")).toBe(true);
        const occurrences = (merged.match(/^A person wrote this\.\r?$/gm) ?? []).length;
        expect(occurrences).toBeGreaterThan(0);
        const result = generateLogWithStats(historyOf(origin), { ...DATED, existing: merged });
        expect(result.bytes).toBe(merged);
        expect(result.stats.leftAlone).toBe(true);
        expect(result.stats.dropped).toBe(occurrences);
        expect(result.stats.firstForeign).toBe("A person wrote this.");
        const twice = `${merged}A person wrote this.\nA person wrote this.\n`;
        const counted = generateLogWithStats(historyOf(origin), { ...DATED, existing: twice });
        expect(counted.bytes).toBe(twice);
        expect(counted.stats.dropped).toBe(occurrences + 2);
      }
    });
  });

  test("note 7: a title between a person's own lines stays foreign", () => {
    const between = "A person's note.\n# Change log\nMore of the note.\n";
    const result = generateLogWithStats(COMMITS, { ...DATED, existing: between });
    expect(result.bytes).toBe(between);
    expect(result.stats.leftAlone).toBe(true);
    expect(result.stats.dropped).toBe(3);
    expect(result.stats.firstForeign).toBe("A person's note.");
    expect(result.firstForeignLine).toBe(1);

    const otherHeading = "# Change log\n\n## Release notes\n\nA person's note.\n";
    const headed = generateLogWithStats([], { ...DATED, existing: otherHeading });
    expect(headed.bytes).toBe(otherHeading);
    expect(headed.stats.leftAlone).toBe(true);
    expect(headed.stats.dropped).toBe(3);
    expect(headed.stats.firstForeign).toBe("# Change log");

    const repeatedCopy = `${generateLog(COMMITS, DATED)}${generateLog(COMMITS, DATED)}`;
    const twoCopies = generateLogWithStats(COMMITS, { ...DATED, existing: repeatedCopy });
    expect(twoCopies.stats.leftAlone).toBeUndefined();
    expect(twoCopies.bytes).toBe(DATED_OUTPUT);
    expect(twoCopies.stats.added).toBe(0);
    expect(twoCopies.stats.carriedForward).toBe(0);
    expect(twoCopies.stats.dropped).toBe(0);
  });

  test("converting a 40-commit old log keeps every entry, is byte-stable, and one more commit adds one line", () => {
    const folders = ["docs/alpha", "docs/beta", "docs/gamma", "docs/delta", "docs/epsilon"];
    const offsets = ["Z", "-06:00", "+09:30"];
    const commits: GitCommit[] = Array.from({ length: 40 }, (_, i) => {
      const folder = folders[i % folders.length] as string;
      const day = String(1 + (i % 20)).padStart(2, "0");
      const hour = String(6 + (i % 12)).padStart(2, "0");
      const minute = String((i * 7) % 60).padStart(2, "0");
      const offset = offsets[i % offsets.length] as string;
      return {
        hash: `h${String(i).padStart(3, "0")}`,
        timestamp: `2026-07-${day}T${hour}:${minute}:00${offset}`,
        subject: `Change ${i}`,
        files: [`${folder}/file-${i}.md`],
      };
    });

    const old = generateLog(commits);
    const converted = generateLogWithStats(commits, { ...DATED, existing: old });
    expect(converted.stats.converted).toBe(true);
    expect(converted.stats.leftAlone).toBeUndefined();
    expect(converted.stats.dropped).toBe(0);
    expect(converted.bytes).toBe(generateLog(commits, DATED));

    const oldEntries = logEntries(old, "folder");
    const newEntries = logEntries(converted.bytes, "dated");
    expect(oldEntries.length).toBe(40);
    expect(newEntries.length).toBe(40);
    expect(new Set(newEntries.map((entry) => entry.folder)).size).toBe(5);
    expect(
      new Set(newEntries.map((entry) => (entry.timestamp.endsWith("Z") ? "Z" : entry.timestamp.slice(-6)))).size,
    ).toBe(3);
    const oldByHash = new Map(oldEntries.map((entry) => [entry.hash, entry]));
    for (const entry of newEntries) {
      expect(oldByHash.get(entry.hash)).toEqual(entry);
    }
    const entryLines = (text: string): number => text.split("\n").filter((line) => line.startsWith("- ")).length;
    expect(entryLines(converted.bytes)).toBe(40);

    const again = generateLogWithStats(commits, { ...DATED, existing: converted.bytes });
    expect(again.bytes).toBe(converted.bytes);
    expect(again.stats).toEqual({ added: 0, carriedForward: 0, dropped: 0, droppedSamples: [] });

    const extra: GitCommit = {
      hash: "h999",
      timestamp: "2026-07-21T12:00:00Z",
      subject: "Change 40",
      files: ["docs/alpha/file-40.md"],
    };
    const extended = generateLogWithStats([...commits, extra], { ...DATED, existing: again.bytes });
    expect(extended.bytes).toBe(generateLog([...commits, extra], DATED));
    expect(extended.stats.added).toBe(1);
    expect(extended.stats.carriedForward).toBe(0);
    expect(extended.stats.dropped).toBe(0);
    expect(extended.stats.converted).toBeUndefined();
    expect(entryLines(extended.bytes)).toBe(41);
    expect(entryLines(extended.bytes) - entryLines(again.bytes)).toBe(1);
    expect(extended.bytes).toContain("- 2026-07-21T12:00:00Z h999 `docs/alpha` Change 40");
  });

  test("an index without markers is left alone", () => {
    const g = buildGraph(
      [concept("index.md", { title: "Docs" }), concept("adr/0001.md", { title: "One" })],
      V3,
      V3_PROFILE,
    );
    const rootBytes =
      '---\nokf_version: "0.3"\ntitle: Docs\nlicense: MIT\nx_custom: kept\n---\n\n# Docs\n\nAuthored prose.\n';
    const subBytes = "# ADRs\n\nAuthored prose.\n";
    const out = generateIndexes(g, {
      existing: new Map([
        ["index.md", rootBytes],
        ["adr/index.md", subBytes],
      ]),
    });
    expect(out.get("index.md")).toBe(rootBytes);
    expect(out.get("adr/index.md")).toBe(subBytes);

    const blank = generateIndexes(g, { existing: new Map([["adr/index.md", "   \n\n"]]) });
    expect(blank.get("adr/index.md")).toBe(`# adr\n\n${INDEX_BLOCK_BEGIN}\n- [One](0001.md)\n${INDEX_BLOCK_END}\n`);
  });

  test("index lines carry the description, else the summary", () => {
    const g = buildGraph(
      [
        concept("index.md", { title: "Docs" }),
        concept("adr/one.md", { title: "One", description: "First description." }),
        concept("adr/two.md", { title: "Two", summary: "Fallback summary." }),
        concept("adr/three.md", { title: "Three" }),
        concept("adr/four.md", { title: "Four", description: "Line one\nline two" }),
        concept("adr/child/deep.md", { title: "Deep" }),
      ],
      V3,
      V3_PROFILE,
    );
    const rootFrontmatter = '---\nokf_version: "0.3"\ntitle: Docs\nlicense: MIT\nx_unknown: kept\n---\n';
    const rootExisting = `${rootFrontmatter}\n# Docs\n\n${INDEX_BLOCK_BEGIN}\n- [stale](stale.md)\n${INDEX_BLOCK_END}\n`;
    const out = generateIndexes(g, { existing: new Map([["index.md", rootExisting]]) });
    const root = out.get("index.md") ?? "";
    expect(root.slice(0, rootFrontmatter.length)).toBe(rootFrontmatter);
    expect(root).toContain("- [adr](adr/index.md)");
    expect(root).not.toContain("stale");

    const adr = out.get("adr/index.md") ?? "";
    expect(adr).toBe(
      [
        "# adr",
        "",
        INDEX_BLOCK_BEGIN,
        "- [child](child/index.md)",
        "- [Four](four.md) - Line one line two",
        "- [One](one.md) - First description.",
        "- [Three](three.md)",
        "- [Two](two.md) - Fallback summary.",
        INDEX_BLOCK_END,
        "",
      ].join("\n"),
    );

    const fresh = generateIndexes(g);
    expect(fresh.get("index.md")?.startsWith("---")).toBe(false);
    expect(fresh.get("adr/index.md")?.startsWith("---")).toBe(false);
  });

  test("note 7: index descriptions escape ], keep HTML and { raw, and spaces-only falls back", () => {
    const g = buildGraph(
      [
        concept("adr/one.md", { title: "Plan [B]", description: "Uses <b>bold</b> {braces} and A] B[" }),
        concept("adr/two.md", { title: "Two", description: "   ", summary: "Fallback summary." }),
        concept("adr/three.md", { title: "Three", description: "   " }),
      ],
      V3,
      V3_PROFILE,
    );
    expect(generateIndexes(g).get("adr/index.md")).toBe(
      [
        "# adr",
        "",
        INDEX_BLOCK_BEGIN,
        "- [Plan \\[B\\]](one.md) - Uses <b>bold</b> {braces} and A\\] B\\[",
        "- [Three](three.md)",
        "- [Two](two.md) - Fallback summary.",
        INDEX_BLOCK_END,
        "",
      ].join("\n"),
    );
  });

  test("a description cannot close the managed block", () => {
    const g = buildGraph(
      [concept("adr/one.md", { title: "One", description: "Contains <!-- lore:index:end --> marker" })],
      V3,
      V3_PROFILE,
    );
    const first = generateIndexes(g).get("adr/index.md") ?? "";
    expect(first).toBe(
      [
        "# adr",
        "",
        INDEX_BLOCK_BEGIN,
        "- [One](one.md) - Contains &lt;!-- lore:index:end --&gt; marker",
        INDEX_BLOCK_END,
        "",
      ].join("\n"),
    );
    expect(first.split(INDEX_BLOCK_END).length).toBe(2);
    const second = generateIndexes(g, { existing: new Map([["adr/index.md", first]]) }).get("adr/index.md");
    expect(second).toBe(first);
  });
});
