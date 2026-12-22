/**
 * okf-bundle-table.test.ts — `lore check` and `lore validate` judge a file by the same bundle.
 *
 * One table for both commands: every fault x every arrangement of bundles x every way to name the
 * target (`test/support/okf-bundle-table.ts`). `check` is the measure. Where `validate` may answer
 * differently, {@link ALLOWED} says so with the reason; any other difference fails.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { foldersUpTo } from "../src/commands/bundle-of";
import { runCheck } from "../src/commands/check";
import { runValidate } from "../src/commands/validate";
import { isReservedPath, isRootIndexOf } from "../src/core/okf-paths";
import {
  argsOf,
  CALLS,
  type Call,
  digestOf,
  FAULTS,
  type FaultName,
  LAYOUTS,
  type LayoutName,
  oldCommandsOf,
  runCommand,
  verdictOf,
  writeFixture,
} from "./support/okf-bundle-table";

const COMMANDS = { runCheck, runValidate };
const FAULT_NAMES = Object.keys(FAULTS) as FaultName[];
const LAYOUT_NAMES = Object.keys(LAYOUTS) as LayoutName[];
const WINDOWS = process.platform === "win32";

/** The verdict on each fault (see `verdictOf`); a fault that is not named is `0`, no finding. */
type Column = Partial<Record<FaultName, string>>;

/** The target does not hold the faulty file, or no rule of the target reads it. */
const NOTHING: Column = {};

/** The target is part of a 0.3 bundle: every fault is judged by 0.3. */
const IN_03: Column = {
  "frontmatter in a sub-index": "6 index-format",
  "no mapping in a sub-index": "6 index-format",
  "frontmatter in a log": "6 log-format",
  "blank first line": "0 opening-fence",
  "unclosed fence": "6 frontmatter",
  "opening fence with a space": "0 opening-fence",
  "closing fence with a space": "6 frontmatter",
  "bad log heading": "6 log-format",
  "YAML error in the root index": "6 frontmatter",
  "root index linked outside": "6 refused",
  "unquoted yes in a page": "0 quote-safety",
};

/** `docs/` below a 0.3 root: only the faults of the root index reach it. */
const BELOW_03_ROOT: Column = {
  "blank first line": "0 opening-fence",
  "unclosed fence": "6 frontmatter",
  "opening fence with a space": "0 opening-fence",
  "closing fence with a space": "6 frontmatter",
  "YAML error in the root index": "6 frontmatter",
  "root index linked outside": "6 refused",
};

/** Under a target that is no 0.3 bundle, 0.3 judges the pages and no index.md or log.md. */
const PAGES_BY_03: Column = { "unquoted yes in a page": "0 quote-safety" };

/** An older bundle, with none of its own root index in the target. */
const OLD_PAGES: Column = {
  "frontmatter in a sub-index": "6 frontmatter",
  "frontmatter in a log": "6 frontmatter",
  "unquoted yes in a page": "6 quote-safety",
};

/** What `check` says of a faulty root index that no 0.3 rule judges. */
const CHECK_OLD_ROOT: Column = {
  "unclosed fence": "6",
  "opening fence with a space": "1 refused",
  "closing fence with a space": "6 refused",
  "YAML error in the root index": "6 refused",
};

/** What `validate` says of the same root index. */
const VALIDATE_OLD_ROOT: Column = {
  "closing fence with a space": "6 frontmatter",
  "YAML error in the root index": "6 frontmatter",
};

/** An older `docs/` whose own root index cannot be read ends `validate`, as it did before 0.3. */
const VALIDATE_OLD_DOCS: Column = {
  ...OLD_PAGES,
  "closing fence with a space": "6 refused",
  "YAML error in the root index": "6 refused",
};

/**
 * The same with the warning that `okf_version` is no key of a page, drawn by a root index in the
 * target that is read as a page: on every fault, except where the run was refused or `silent` says
 * the index is not read.
 */
function withVersionWarning(column: Column, silent: readonly FaultName[] = []): Column {
  return Object.fromEntries(
    FAULT_NAMES.map((fault) => {
      const [code, ...rules] = (column[fault] ?? "0").split(" ");
      const warned = rules.includes("refused") || silent.includes(fault) ? rules : [...rules, "frontmatter"];
      return [fault, [code, ...[...new Set(warned)].sort()].join(" ")];
    }),
  );
}

const LINKED: readonly FaultName[] = ["root index linked outside"];
const CHECK_OLD_TREE = withVersionWarning({ ...OLD_PAGES, ...CHECK_OLD_ROOT }, LINKED);
const VALIDATE_OLD_TREE = withVersionWarning({ ...OLD_PAGES, ...VALIDATE_OLD_ROOT }, LINKED);

type Judged = Column | { readonly check: Column; readonly validate: Column };

/** A second, older bundle beside a 0.3 `docs/`. */
function secondOld(validateBundle: Column): Partial<Record<Call, Judged>> {
  return {
    alone: NOTHING,
    other: NOTHING,
    bundle: { check: { ...PAGES_BY_03, ...CHECK_OLD_ROOT }, validate: validateBundle },
    folder: { check: PAGES_BY_03, validate: OLD_PAGES },
    ".": {
      check: { ...PAGES_BY_03, "unclosed fence": "6", "opening fence with a space": "1 refused" },
      validate: PAGES_BY_03,
    },
  };
}

/** The verdicts of the whole table. The call with one file is `validate`'s verdict on its folder. */
const EXPECTED: Readonly<Record<LayoutName, Partial<Record<Call, Judged>>>> = {
  "only docs/ 0.3": {
    alone: IN_03,
    bundle: IN_03,
    folder: IN_03,
    ".": { check: { ...PAGES_BY_03, ...CHECK_OLD_ROOT }, validate: { ...PAGES_BY_03, ...VALIDATE_OLD_ROOT } },
  },
  "docs/ 0.3 + second 0.3": {
    alone: NOTHING,
    other: NOTHING,
    bundle: IN_03,
    folder: IN_03,
    ".": {
      check: { ...PAGES_BY_03, "unclosed fence": "6", "opening fence with a space": "1 refused" },
      validate: PAGES_BY_03,
    },
  },
  "docs/ 0.3 + second 0.2": secondOld(VALIDATE_OLD_TREE),
  "docs/ 0.3 + second 0.1": secondOld(VALIDATE_OLD_TREE),
  "docs/ 0.3 + second without a version": secondOld({ ...OLD_PAGES, ...VALIDATE_OLD_ROOT }),
  "docs/ 0.2 + second 0.3": {
    alone: NOTHING,
    other: NOTHING,
    bundle: IN_03,
    folder: IN_03,
    ".": { check: CHECK_OLD_TREE, validate: VALIDATE_OLD_TREE },
  },
  "docs/ 0.2 with the fault + second 0.3": {
    alone: { check: { ...OLD_PAGES, ...CHECK_OLD_ROOT }, validate: VALIDATE_OLD_DOCS },
    other: NOTHING,
    bundle: { check: { ...OLD_PAGES, ...CHECK_OLD_ROOT }, validate: VALIDATE_OLD_DOCS },
    folder: { check: OLD_PAGES, validate: VALIDATE_OLD_DOCS },
    ".": {
      check: {
        ...withVersionWarning({ ...OLD_PAGES, ...CHECK_OLD_ROOT }),
        "closing fence with a space": "6 frontmatter refused",
        "YAML error in the root index": "6 frontmatter refused",
      },
      validate: withVersionWarning(VALIDATE_OLD_DOCS),
    },
  },
  "versionless docs/ + 0.3 folder below": {
    alone: { check: CHECK_OLD_TREE, validate: VALIDATE_OLD_TREE },
    other: { check: CHECK_OLD_TREE, validate: VALIDATE_OLD_TREE },
    ".": { check: CHECK_OLD_TREE, validate: VALIDATE_OLD_TREE },
    bundle: IN_03,
    folder: IN_03,
  },
  "bundle at the repository's root": { alone: BELOW_03_ROOT, bundle: IN_03, folder: IN_03 },
};

/** Why `validate` may differ from `check`, by the two verdicts. Nothing else may differ. */
const OWN_RULE = "`check` has its own rule for an unclosed block (double-frontmatter); the old page rules have none";
const CRASH = "`check` ends with an error on `--- ` in an old bundle, as it did before 0.3; `validate` reads the file";
const REPORTS = "the same fault and exit code: `check` ends the run with it, `validate` reports it as a finding";
const OLD_DOCS = "an older docs/ whose root index cannot be read has always ended `validate`, whatever its target";
const OWN_STATE =
  "an older bundle beside a 0.3 docs/ is judged by its own rules in `validate`, as before 0.3; `check` takes the page rules of docs/";
const ALLOWED: Readonly<Record<string, string>> = {
  "check 6 | validate 0": OWN_RULE,
  "check 6 | validate 0 frontmatter": OWN_RULE,
  "check 6 frontmatter | validate 0 frontmatter": OWN_RULE,
  "check 1 refused | validate 0": CRASH,
  "check 1 refused | validate 0 frontmatter": CRASH,
  "check 6 refused | validate 6 frontmatter": REPORTS,
  "check 0 | validate 6 refused": OLD_DOCS,
  "check 6 frontmatter refused | validate 6 refused": OLD_DOCS,
  "check 0 | validate 0 frontmatter": OWN_STATE,
  "check 0 | validate 6 frontmatter": OWN_STATE,
  "check 0 quote-safety | validate 6 quote-safety": OWN_STATE,
  "check 0 quote-safety | validate 6 frontmatter quote-safety": OWN_STATE,
};

function expectedOf(layout: LayoutName, call: Call, fault: FaultName): { check: string; validate: string } {
  const judged = EXPECTED[layout][call === "file" ? "folder" : call];
  if (judged === undefined) {
    throw new Error(`no expected verdicts for ${layout} | ${call}`);
  }
  const both = judged as { check?: Column; validate?: Column };
  const check = (both.check ?? (judged as Column))[fault] ?? "0";
  const validate = (both.validate ?? (judged as Column))[fault] ?? "0";
  // `check` takes a bundle or a folder of it, never a single file.
  return { check: call === "file" ? "2 refused" : check, validate };
}

/** What the source of ce91cda printed: a digest for each fault, by command, layout and call. */
const BEFORE = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "okf-old-bundles", "bundle-table.json"), "utf8"),
) as Record<string, string>;

describe("OCTX-954 E2 — check and validate take the bundle of a file from one place", () => {
  for (const [ending, newline] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const) {
    test.each(LAYOUT_NAMES)(`%s (${ending})`, async (layoutName) => {
      const layout = LAYOUTS[layoutName];
      const got: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      for (const [index, faultName] of FAULT_NAMES.entries()) {
        const fault = FAULTS[faultName];
        if (WINDOWS && "linkedOutside" in fault) continue; // a file link needs a privilege there
        const fx = writeFixture(layout, fault, newline);
        try {
          for (const call of CALLS) {
            const args = argsOf(layout, fault, call);
            if (args === null) continue;
            const cell = `${faultName} | ${call}`;
            const runs = {
              check: await runCommand(COMMANDS, "check", fx.root, args),
              validate: await runCommand(COMMANDS, "validate", fx.root, args),
            };
            got[cell] = { check: verdictOf(runs.check), validate: verdictOf(runs.validate) };
            want[cell] = expectedOf(layoutName, call, faultName);
            // The digests were recorded with LF on a system whose paths have `/`.
            if (newline === "\n" && !WINDOWS) {
              for (const command of oldCommandsOf(layoutName, call)) {
                const row = `${command} | ${layoutName} | ${call}`;
                got[`${row} | ${faultName}`] = digestOf(runs[command]);
                want[`${row} | ${faultName}`] = BEFORE[row]?.split(" ")[index] ?? "not recorded";
              }
            }
          }
        } finally {
          fx.dispose();
        }
      }
      expect(got).toEqual(want);
    }, 60_000);
  }

  test("every difference between the two commands has its reason, and every reason a difference", () => {
    const found = new Set<string>();
    for (const layout of LAYOUT_NAMES) {
      for (const call of Object.keys(EXPECTED[layout]) as Call[]) {
        for (const fault of FAULT_NAMES) {
          const { check, validate } = expectedOf(layout, call, fault);
          if (check !== validate) found.add(`check ${check} | validate ${validate}`);
        }
      }
    }
    expect([...found].sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});

describe("OCTX-954 E2 — native paths, by the rules of either system", () => {
  test("the root index of a bundle is found under a drive letter and a share", () => {
    for (const [root, file] of [
      ["C:\\r\\docs", "C:\\r\\docs\\index.md"],
      ["C:\\r\\docs", "c:\\r\\docs\\index.md"],
      ["c:\\r\\docs", "C:/r/docs/index.md"],
      ["\\\\host\\share\\docs", "\\\\host\\share\\docs\\index.md"],
      ["docs", "docs\\index.md"],
      ["", "index.md"],
    ] as const) {
      expect([root, file, isRootIndexOf(root, file, win32)]).toEqual([root, file, true]);
    }
    for (const [root, file] of [
      ["C:\\r\\docs", "C:\\r\\docs\\sub\\index.md"],
      ["C:\\r\\docs", "C:\\r\\index.md"],
      ["C:\\r\\docs", "D:\\r\\docs\\index.md"],
      ["C:\\r\\docs", "C:\\r\\docs\\log.md"],
      ["\\\\host\\share\\docs", "\\\\host\\other\\docs\\index.md"],
      ["", "sub/index.md"],
    ] as const) {
      expect([root, file, isRootIndexOf(root, file, win32)]).toEqual([root, file, false]);
    }
    expect(isRootIndexOf("/r/docs", "/r/docs/index.md", posix)).toBe(true);
    expect(isRootIndexOf("/r/docs", "/r/docs/sub/index.md", posix)).toBe(false);
  });

  test("without a path module the rules are those of the running system", () => {
    const root = join(import.meta.dir, "docs");
    expect(isRootIndexOf(root, join(root, "index.md"))).toBe(true);
    expect(isRootIndexOf(root, join(root, "sub", "index.md"))).toBe(false);
  });

  test("a reserved file is known by its name under a native folder", () => {
    for (const file of ["C:\\r\\docs\\index.md", "c:\\r\\docs\\sub\\log.md", "\\\\host\\share\\docs\\index.md"]) {
      expect([file, isReservedPath(file, win32)]).toEqual([file, true]);
    }
    expect(isReservedPath("C:\\r\\docs\\my-index.md", win32)).toBe(false);
    expect(isReservedPath("docs/sub/log.md")).toBe(true);
  });

  test("the search for a bundle root stops at its boundary, in either spelling of the drive", () => {
    const folders = ["C:\\r\\docs\\sub", "C:\\r\\docs", "C:\\r"];
    expect(foldersUpTo("C:\\r\\docs\\sub", "C:\\r", win32)).toEqual(folders);
    expect(foldersUpTo("C:\\r\\docs\\sub", "c:\\r", win32)).toEqual(folders);
    expect(foldersUpTo("\\\\host\\share\\r\\docs", "\\\\host\\share\\r", win32)).toEqual([
      "\\\\host\\share\\r\\docs",
      "\\\\host\\share\\r",
    ]);
    expect(foldersUpTo("/r/docs/sub", "/r", posix)).toEqual(["/r/docs/sub", "/r/docs", "/r"]);
    // A boundary that is not above the folder: up to the root of the drive, and no endless loop.
    expect(foldersUpTo("C:\\r", "D:\\x", win32)).toEqual(["C:\\r", "C:\\"]);
  });
});
