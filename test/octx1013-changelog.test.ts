import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
const unreleased = changelog.slice(changelog.indexOf("## [Unreleased]"), changelog.indexOf("## [1.0.2]"));
const surface = readFileSync(join(ROOT, "docs/reference/cli-surface.md"), "utf8");
const squeeze = (text: string): string => text.replace(/\s+/g, " ");

describe("OCTX-1013: the changelog states the migrate fixes in Unreleased", () => {
  test("the schema rewrite entry says what a user notices and names 1.0.2 and older", () => {
    expect(unreleased).toContain(
      "Opum Context 1.0.2 and older could leave a JSON file below `docs/` invalid when a text in it held such a line",
    );
    expect(unreleased).toContain("`git diff` after the move shows it");
  });

  test("the mid-run edit entry says files are put back or left alone and names git diff", () => {
    expect(unreleased).toContain("`migrate` keeps edits saved while it runs");
    expect(unreleased).toContain("compare it with `git diff`");
  });
});

describe("OCTX-1013: the changelog and reference state the 1.0.3 repairs for points 2 to 7", () => {
  const unreleasedText = squeeze(unreleased);
  const surfaceText = squeeze(surface);

  test("the linked docs step says to commit the copy in Git and only look at it outside a worktree", () => {
    const step = "says to look at the copy and commit it (`git add docs && git commit -- docs/.`";
    expect(unreleasedText).toContain(step);
    expect(surfaceText).toContain(step);
    expect(unreleasedText).toContain(
      "outside a Git worktree there is no commit step, and it says to look at the copy, then run `migrate` again",
    );
    expect(surfaceText).toContain("outside a Git worktree, look at the copy and rerun");
  });

  test("the filter entry states when the wildcard line is printed and that every exact line is shown", () => {
    expect(unreleasedText).toContain(
      "It prints each line on a line of its own, for one affected file and the wildcard too",
    );
    expect(unreleasedText).toContain(
      "prints that wildcard line only when every tracked file under `.lore/` has that one filter",
    );
    expect(unreleasedText).toContain(
      "one exact line per affected file with its new path, quoted as needed, each on a line of its own, however many there are",
    );
    expect(surfaceText).toContain("on its own line");
    expect(surfaceText).toContain(
      "`.opum/context/** filter=<name> diff=<name>` only if all tracked old-folder files have it",
    );
    expect(surfaceText).toContain("else one exact line per affected file at its new path, one per line, however many");
    expect(unreleasedText).not.toContain("up to 20");
    expect(surfaceText).not.toContain("up to 20");
  });

  test("the sync entry states the recorded bytes and the last comparison of pages and rollback copies", () => {
    expect(unreleasedText).toContain("`sync` records the bytes it read for each page");
    expect(unreleasedText).toContain(
      "compares every page and its rollback copy with those bytes directly before writing",
    );
    expect(unreleasedText).toContain(
      "a waiting run compares again after collecting its rollback copies and computes again if anything differs",
    );
    expect(surfaceText).toContain(
      "`sync` compares every planned page and its rollback copy with the bytes read (before-image), also when a waiting run replays a stored plan (again after collecting copies)",
    );
  });

  test("the rollback entry limits the beginning-of-the-write rule to the failed write", () => {
    expect(unreleasedText).toContain(
      "a completed write is put back only when it still holds exactly what `migrate` wrote; only the write that failed may still hold the beginning of it",
    );
    expect(surfaceText).toContain("completed writes only on exact match, the failed write also on its beginning");
  });

  test("the schema entry limits the double-quoted key and value to colon form anywhere and TOML = at line start", () => {
    expect(unreleasedText).toContain(
      'a double-quoted `"$schema"` key with a double-quoted value changes wherever it stands on a line when written with a colon',
    );
    expect(unreleasedText).toContain("only at the start of a line when written with `=` (TOML)");
    expect(unreleasedText).toContain("Text without such a double-quoted key and value");
    expect(surfaceText).toContain('in `.json` only a double-quoted `"$schema"` key and value');
    expect(surfaceText).toContain("double-quoted colon keys/values anywhere on a line");
    expect(surfaceText).toContain("TOML `=` only at line start");
    expect(surfaceText).toContain("unquoted or single-quoted keys at line start, after `- ` or `{`");
  });

  test("a short new entry and the reference state the UTF-8 refusal and how to recover", () => {
    expect(unreleasedText).toContain(
      "`sync`, `link`, `unlink` and `rename` refuse to rewrite a page that isn't UTF-8 text.",
    );
    expect(unreleasedText).toContain("isn't UTF-8 text and nothing was written");
    expect(unreleasedText).toContain("save it as UTF-8 in your editor, then run the command again");
    expect(unreleasedText).toContain("Pages that are only read are not refused");
    for (const verb of ["sync", "link", "unlink", "rename"]) {
      expect(surfaceText).toContain(
        `a page to rewrite isn't UTF-8 text (nothing written; save as UTF-8 in your editor, rerun \`${verb}\`)`,
      );
    }
  });
});
