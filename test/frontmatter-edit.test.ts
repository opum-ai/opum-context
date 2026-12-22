import { describe, expect, test } from "bun:test";
import * as yaml from "js-yaml";
import {
  applyEdits,
  type EditCodec,
  editFrontmatter,
  type FrontmatterEdit,
  REMOVE,
  spliceAndCheck,
} from "../src/core/frontmatter-edit";
import { LoreError } from "../src/errors";

const codec: EditCodec = {
  load: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  dump: (mapping) => yaml.dump(mapping, { schema: yaml.CORE_SCHEMA }),
};
const REFUSAL_HINT = "edit that key by hand, or write the frontmatter as simple `key: value` lines without anchors";
function expectRefused(head: string, edits: readonly FrontmatterEdit[], usedCodec: EditCodec = codec): void {
  try {
    editFrontmatter("doc.md", head, edits, usedCodec);
    throw new Error("expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
    expect((error as LoreError).message).toMatch(/^cannot change .* in doc\.md without changing other frontmatter$/);
    expect((error as LoreError).hint).toBe(REFUSAL_HINT);
    expect((error as LoreError).input).toEqual({ path: "doc.md" });
  }
}
function expectMessage(run: () => unknown, message: string): void {
  try {
    run();
    throw new Error("expected refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
    expect((error as LoreError).message).toBe(message);
  }
}
describe("frontmatter-edit", () => {
  test("unedited keys keep their bytes", () => {
    const head = [
      "---",
      "type:   Reference",
      'status: "draft"',
      "tags: ['a',   'b']",
      "count: 0x10",
      "summary: >",
      "  folded",
      "  text",
      "x-example:",
      "  odd:   value",
      "",
      "  keep: 'single'",
      "---",
      "",
    ].join("\n");
    const out = editFrontmatter("doc.md", head, [{ path: ["status"], value: "deprecated" }], codec);
    expect(out).toBe(head.replace('status: "draft"', "status: deprecated"));
  });
  test("comments after the first key survive", () => {
    const head = "---\nfirst: one # after first\n# between\nsecond: two\n---\n";
    const out = editFrontmatter(
      "doc.md",
      head,
      [
        { path: ["first"], value: "ONE" },
        { path: ["second"], value: "TWO" },
      ],
      codec,
    );
    expect(out).toBe("---\nfirst: ONE # after first\n# between\nsecond: TWO\n---\n");
  });
  test("a comment on the edited line survives", () => {
    const head = "---\nstatus: draft # note\ntype: Reference\n---\n";
    const out = editFrontmatter("doc.md", head, [{ path: ["status"], value: "deprecated" }], codec);
    expect(out).toBe("---\nstatus: deprecated # note\ntype: Reference\n---\n");
  });
  test("a comment above the next key stays with that key", () => {
    const head = "---\na: 1\n# about b\n\nb: 2\n---\n";
    const out = editFrontmatter("doc.md", head, [{ path: ["a"], value: ["x"] }], codec);
    expect(out).toBe("---\na:\n  - x\n# about b\n\nb: 2\n---\n");
  });
  test("block text containing a hash line is kept", () => {
    const head = "---\nx-example:\n  note: |\n    line\n    # x\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec)).toBe(
      head.replace("type: Reference", "type: Story"),
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["x-example"], value: { note: "line\n# x\n" } }], codec)).toBe(
      head,
    );
  });
  test("a nested value changes only its own token", () => {
    const flow = "---\nsources: [{resource: b.md}]\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", flow, [{ path: ["sources", 0, "resource"], value: "c.md" }], codec)).toBe(
      '---\nsources: [{resource: "c.md"}]\ntype: Reference\n---\n',
    );
    const block = "---\nsources:\n  - resource: b.md\n    title: B\n---\n";
    expect(
      editFrontmatter("doc.md", block, [{ path: ["sources", 0, "resource"], value: "../reference/orders.md" }], codec),
    ).toBe("---\nsources:\n  - resource: ../reference/orders.md\n    title: B\n---\n");
  });
  test("a missing key is added last", () => {
    const head = "---\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "draft" }], codec)).toBe(
      "---\ntype: Reference\nstatus: draft\n---\n",
    );
    const noTrailingNewline = "---\ntype: Reference\n---";
    expect(editFrontmatter("doc.md", noTrailingNewline, [{ path: ["status"], value: "draft" }], codec)).toBe(
      "---\ntype: Reference\nstatus: draft\n---",
    );
  });
  test("a removed key takes only its own lines", () => {
    const head = "---\nstatus: draft\ntasks:\n  - A-1\n  - A-2\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["tasks"], value: REMOVE }], codec)).toBe(
      "---\nstatus: draft\ntype: Reference\n---\n",
    );
    const last = "---\na: 1\nb: 2\n---\n";
    expect(editFrontmatter("doc.md", last, [{ path: ["b"], value: REMOVE }], codec)).toBe("---\na: 1\n---\n");
  });
  test("CRLF and BOM are kept", () => {
    const head = '\uFEFF---\r\ntype: Reference\r\nstatus: "draft" # note\r\n---\r\n';
    const out = editFrontmatter("doc.md", head, [{ path: ["status"], value: "deprecated" }], codec);
    expect(out).toBe("\uFEFF---\r\ntype: Reference\r\nstatus: deprecated # note\r\n---\r\n");
  });
  test("an edit that breaks an alias is refused", () => {
    expectRefused("---\na: &x 1\nb: *x\n---\n", [{ path: ["a"], value: ["A-1"] }]);
    expectRefused("---\na: &x\n  k: v\nb: *x\n---\n", [{ path: ["a", "k"], value: "w" }]);
  });
  test("a flow-style block is refused", () => {
    expectRefused("---\n{type: A}\n---\n", [{ path: ["type"], value: "B" }]);
  });
  test("overlapping edits are refused before splicing", () => {
    expectRefused("---\na: 1\n# me\ntype: A\n---\n", [
      { path: ["a"], value: REMOVE },
      { path: ["a"], value: REMOVE },
    ]);
    expectRefused("---\nstatus: deprecated\n# me\ntype: A\n---\n", [
      { path: ["status"], value: "draft" },
      { path: ["status"], value: REMOVE },
    ]);
    expectRefused("---\ntags: [a]\ntype: A\n---\n", [
      { path: ["tags", 0], value: "b" },
      { path: ["tags"], value: ["c"] },
    ]);
    expectRefused("---\ntype: Reference\n---\n", [
      { path: ["status"], value: "draft" },
      { path: ["status"], value: "draft" },
    ]);
    expect(
      editFrontmatter(
        "doc.md",
        "---\nsources: [{resource: a.md, title: A}]\n---\n",
        [
          { path: ["sources", 0, "resource"], value: "b.md" },
          { path: ["sources", 0, "title"], value: "B" },
        ],
        codec,
      ),
    ).toBe('---\nsources: [{resource: "b.md", title: "B"}]\n---\n');
  });
  test("several appends of different new keys keep their order", () => {
    const head = "---\ntype: Reference\n---\n";
    expect(
      editFrontmatter(
        "doc.md",
        head,
        [
          { path: ["status"], value: "draft" },
          { path: ["owner"], value: "me" },
        ],
        codec,
      ),
    ).toBe("---\ntype: Reference\nstatus: draft\nowner: me\n---\n");
  });
  test("a long comment line does not hang", () => {
    const head = `---\n${"#".repeat(5000)}\ntype: Reference\n---\n`;
    const out = editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec);
    expect(out).toBe(head.replace("type: Reference", "type: Story"));
  }, 1000);
  test("many comment lines before the first key do not hang", () => {
    const comments = Array.from({ length: 200 }, (_, index) => `# comment ${index}`).join("\n");
    const head = `---\n${comments}\ntype: Reference\n---\n`;
    const out = editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec);
    expect(out).toBe(head.replace("type: Reference", "type: Story"));
  }, 1000);
  test("a key with no value becomes a list", () => {
    const head = "---\ntasks:\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["tasks"], value: ["A-1"] }], codec)).toBe(
      "---\ntasks:\n  - A-1\ntype: Reference\n---\n",
    );
  });
  test("comments on omitted and one-line flow values are kept", () => {
    const omitted = "---\ntasks: # note\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", omitted, [{ path: ["tasks"], value: ["A-1"] }], codec)).toBe(
      "---\ntasks: # note\n  - A-1\ntype: Reference\n---\n",
    );
    expect(editFrontmatter("doc.md", omitted, [{ path: ["tasks"], value: "draft" }], codec)).toBe(
      "---\ntasks: draft # note\ntype: Reference\n---\n",
    );
    const flow = "---\ntags: [a] # note\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", flow, [{ path: ["tags"], value: ["x", "y"] }], codec)).toBe(
      "---\ntags: # note\n  - x\n  - y\ntype: Reference\n---\n",
    );
    expect(editFrontmatter("doc.md", flow, [{ path: ["tags"], value: "x" }], codec)).toBe(
      "---\ntags: x # note\ntype: Reference\n---\n",
    );
  });
  test("a blank line after block text stays", () => {
    const head = "---\na: |\n  x\n\nb: 1\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["a"], value: "y" }], codec)).toBe("---\na: y\n\nb: 1\n---\n");
    expect(editFrontmatter("doc.md", head, [{ path: ["b"], value: 2 }], codec)).toBe("---\na: |\n  x\n\nb: 2\n---\n");
  });
  test("a keep-chomped block scalar as the last value is handled", () => {
    const head = "---\ntype: Reference\nsummary: |+\n  keep\n\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec)).toBe(
      "---\ntype: Story\nsummary: |+\n  keep\n\n---\n",
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["summary"], value: "flat" }], codec)).toBe(
      "---\ntype: Reference\nsummary: flat\n---\n",
    );
  });
  test("frontmatter with a document-end line is refused", () => {
    const head = "---\ntags: [a]\n# me\n...\n---\n";
    const message = "cannot change frontmatter in doc.md: it has a `...` document-end line";
    expectMessage(() => editFrontmatter("doc.md", head, [{ path: ["tags"], value: ["b"] }], codec), message);
    expectMessage(() => editFrontmatter("doc.md", head, [{ path: ["tags"], value: REMOVE }], codec), message);
  });
  test("mixed line endings and a missing fence keep their own message", () => {
    const edits: FrontmatterEdit[] = [{ path: ["type"], value: "B" }];
    expectMessage(
      () => editFrontmatter("doc.md", "---\r\ntype: A\n---\r\n", edits, codec),
      "mixed line endings in doc.md",
    );
    expectMessage(
      () => editFrontmatter("doc.md", "---\ntype: A\nnot-a-fence\n", edits, codec),
      "frontmatter head in doc.md has no closing fence line",
    );
  });
  test("a comment inside a replaced or removed value is refused", () => {
    const message = (key: string) => `cannot change \`${key}\` in doc.md: a comment inside its value would be lost`;
    for (const [key, head] of [
      ["tasks", "---\ntasks:\n  - A-1 # first\ntype: Reference\n---\n"],
      ["tasks", "---\ntasks:\n  # first\n  - A-1\ntype: Reference\n---\n"],
      ["tags", "---\ntags: [a,\n  b] # note\n---\n"],
      ["tags", "---\ntags: [a,\n  b\n# note\n  ]\n---\n"],
    ] as const) {
      for (const value of [["x"], REMOVE]) {
        expectMessage(() => editFrontmatter("doc.md", head, [{ path: [key], value }], codec), message(key));
      }
    }
  });
  test("a hash inside quoted or block text is not an inner comment", () => {
    const quoted = "---\ntags:\n  - \"a # b\"\n  - 'c\n    # d'\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", quoted, [{ path: ["tags"], value: ["x"] }], codec)).toBe(
      "---\ntags:\n  - x\ntype: Reference\n---\n",
    );
    const block = "---\nnote: |\n  line\n  a # b\n  # c\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", block, [{ path: ["note"], value: REMOVE }], codec)).toBe(
      "---\ntype: Reference\n---\n",
    );
  });
  test("a key line comment after quoted text or a block header is kept, and removed with its key", () => {
    const flow = '---\ntags: ["a # b"] # note\ntype: Reference\n---\n';
    expect(editFrontmatter("doc.md", flow, [{ path: ["tags"], value: ["x"] }], codec)).toBe(
      "---\ntags: # note\n  - x\ntype: Reference\n---\n",
    );
    expect(editFrontmatter("doc.md", flow, [{ path: ["tags"], value: REMOVE }], codec)).toBe(
      "---\ntype: Reference\n---\n",
    );
    const block = "---\nsummary: | # note\n  text\ntype: Reference\n---\n";
    expect(editFrontmatter("doc.md", block, [{ path: ["summary"], value: "flat" }], codec)).toBe(
      "---\nsummary: flat # note\ntype: Reference\n---\n",
    );
  });
  test("overlapping splice ranges are refused", () => {
    const splices = [
      { start: 0, end: 5, text: "a: x\n", order: 0 },
      { start: 3, end: 5, text: "y\n", order: 1 },
    ];
    expectMessage(
      () => spliceAndCheck("doc.md", "a: 1\nb: 2\n", [{ path: ["a"], value: "x" }], splices),
      "cannot change a in doc.md without changing other frontmatter",
    );
  });
  test("a splice range that takes an unedited line is refused", () => {
    const text = "a: 1\n# me\n\nb: 2\n";
    const edits: FrontmatterEdit[] = [{ path: ["a"], value: "x" }];
    const splice = (end: number, replacement = "a: x\n") => [{ start: 0, end, text: replacement, order: 0 }];
    expect(spliceAndCheck("doc.md", text, edits, splice(5))).toBe("a: x\n# me\n\nb: 2\n");
    // one line too long: the comment, the blank line, the next key
    for (const end of [10, 11, text.length]) {
      expectMessage(
        () => spliceAndCheck("doc.md", text, edits, splice(end)),
        "cannot change a in doc.md without changing other frontmatter",
      );
    }
    expectMessage(
      () => spliceAndCheck("doc.md", text, edits, splice(text.length, "a: x\n# me\n\nb: 3\n")),
      "cannot change a in doc.md without changing other frontmatter",
    );
  });
  test("unreadable frontmatter is refused with its true reason", () => {
    const edits: FrontmatterEdit[] = [{ path: ["a"], value: "x" }];
    const refused = (head: string, reason: string) =>
      expectMessage(
        () => editFrontmatter("doc.md", head, edits, codec),
        `cannot change frontmatter in doc.md: ${reason}`,
      );
    refused("---\na: [1\ntype: A\n---\n", "it is not valid YAML (deficient indentation)");
    refused("---\na: 1\na: 2\n---\n", "it has a duplicate key");
    refused("---\n# only\n...\n---\n", "it has a `...` document-end line");
  });
  test("U+2028 and U+2029 do not end a line", () => {
    for (const mark of ["\u2028", "\u2029"]) {
      const head = `---\n  tags: [a] # x${mark}y\n  title: "p${mark}q" # r${mark}s\n# t${mark}u\n---\n`;
      expect(editFrontmatter("doc.md", head, [{ path: ["tags"], value: ["b"] }], codec)).toBe(
        head.replace("tags: [a] # x" + mark + "y", `tags: # x${mark}y\n    - b`),
      );
      const commentsOnly = `---\n# x${mark}y\n---\n`;
      expect(editFrontmatter("doc.md", commentsOnly, [{ path: ["status"], value: "draft" }], codec)).toBe(
        `---\n# x${mark}y\nstatus: draft\n---\n`,
      );
    }
  });
  test("text ending in blank lines is written without a document-end line", () => {
    const out = editFrontmatter("doc.md", "---\na: 1\n---\n", [{ path: ["a"], value: "x\n\n" }], codec);
    expect(out).toBe("---\na: |+\n  x\n\n---\n");
  });
  test("a dump error names the file and the keys", () => {
    const throwingDump: EditCodec = {
      load: codec.load,
      dump: () => {
        throw new Error("dump failed");
      },
    };
    expectRefused("---\ntype: Reference\n---\n", [{ path: ["type"], value: "Story" }], throwingDump);
  });
  test("the caller's own values and arrays are never changed", () => {
    const tags = ["a"];
    const applied = applyEdits({}, [
      { path: ["tags"], value: tags },
      { path: ["tags", 0], value: "b" },
    ]);
    expect(applied).toEqual({ tags: ["b"] });
    expect(tags).toEqual(["a"]);
    const values = ["x"];
    expect(editFrontmatter("doc.md", "---\ntags: []\n---\n", [{ path: ["tags"], value: values }], codec)).toBe(
      "---\ntags:\n  - x\n---\n",
    );
    expect(values).toEqual(["x"]);
  });
  test("U+3000 and no-break space at text ends are written correctly", () => {
    const head = "---\nstatus: draft\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "\u3000lead" }], codec)).toBe(
      "---\nstatus: \u3000lead\n---\n",
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "trail\u3000" }], codec)).toBe(
      "---\nstatus: trail\u3000\n---\n",
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "\u00a0lead" }], codec)).toBe(
      '---\nstatus: "\\_lead"\n---\n',
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "trail\u00a0" }], codec)).toBe(
      '---\nstatus: "trail\\_"\n---\n',
    );
  });
  test("CRLF with block text is kept", () => {
    const head = "---\r\ntype: Reference\r\nsummary: |\r\n  line\r\n  # x\r\n---\r\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec)).toBe(
      "---\r\ntype: Story\r\nsummary: |\r\n  line\r\n  # x\r\n---\r\n",
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["summary"], value: "flat" }], codec)).toBe(
      "---\r\ntype: Reference\r\nsummary: flat\r\n---\r\n",
    );
  });
  test("an emoji before the edited key does not shift offsets", () => {
    const head = "---\n# 🚀\ntitle: 🚀 launch\nstatus: draft\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "deprecated" }], codec)).toBe(
      "---\n# 🚀\ntitle: 🚀 launch\nstatus: deprecated\n---\n",
    );
  });
  test("an indented root and a quoted key keep their bytes", () => {
    const head = '---\n  "type": Reference\n  status: draft\n---\n';
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "deprecated" }], codec)).toBe(
      '---\n  "type": Reference\n  status: deprecated\n---\n',
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["type"], value: "Story" }], codec)).toBe(
      '---\n  "type": Story\n  status: draft\n---\n',
    );
    expect(editFrontmatter("doc.md", head, [{ path: ["owner"], value: "me" }], codec)).toBe(
      '---\n  "type": Reference\n  status: draft\n  owner: me\n---\n',
    );
  });
  test("a missing key is appended after a trailing comment", () => {
    const head = "---\ntype: Reference\n# trailing note\n---\n";
    expect(editFrontmatter("doc.md", head, [{ path: ["status"], value: "draft" }], codec)).toBe(
      "---\ntype: Reference\n# trailing note\nstatus: draft\n---\n",
    );
  });
  test("REMOVE of all keys works alone and with an append", () => {
    const head = "---\na: 1\nb: 2\n---\n";
    expect(
      editFrontmatter(
        "doc.md",
        head,
        [
          { path: ["a"], value: REMOVE },
          { path: ["b"], value: REMOVE },
        ],
        codec,
      ),
    ).toBe("---\n---\n");
    expect(
      editFrontmatter(
        "doc.md",
        head,
        [
          { path: ["a"], value: REMOVE },
          { path: ["b"], value: REMOVE },
          { path: ["c"], value: 3 },
        ],
        codec,
      ),
    ).toBe("---\nc: 3\n---\n");
  });
});
