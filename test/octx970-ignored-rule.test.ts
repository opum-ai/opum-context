/** OCTX-970: the one rule for comparing a name with the names git reports as ignored. */
import { describe, expect, test } from "bun:test";
import { composesNames, ignoredEntries } from "../src/adapters/git-names";

const composed = "a/pr\u00e9cis.md";
const decomposed = composed.normalize("NFD");

describe("the shared name rule", () => {
  test("where git does not compose, the two spellings are two files", () => {
    for (const [listed, other] of [
      [composed, decomposed],
      [decomposed, composed],
    ] as const) {
      const ignored = ignoredEntries([listed, `${listed}.d/`], false);
      expect(ignored.ignoresFile(listed)).toBe(true);
      expect(ignored.ignoresFolder(`${listed}.d`)).toBe(true);
      expect(ignored.ignoresFile(other)).toBe(false);
      expect(ignored.ignoresFolder(`${other}.d`)).toBe(false);
    }
  });

  test("where git composes, the two spellings are one name", () => {
    const ignored = ignoredEntries([composed, `${composed}.d/`], true);
    expect(ignored.ignoresFile(decomposed)).toBe(true);
    expect(ignored.ignoresFolder(`${decomposed}.d`)).toBe(true);
    expect(ignored.ignoresFile(`${decomposed}.d`)).toBe(false);
  });

  test("git composes only on macOS with the setting true, and is asked only there", () => {
    const asked: string[] = [];
    const answer = (value: boolean) => (key: string) => {
      asked.push(key);
      return value;
    };
    const darwin = process.platform === "darwin";
    expect(composesNames(answer(false))).toBe(false);
    expect(composesNames(answer(true))).toBe(darwin);
    expect(asked).toEqual(darwin ? ["core.precomposeunicode", "core.precomposeunicode"] : []);
  });
});
