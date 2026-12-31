import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { migrateDataDirectory, rewriteSchemaPaths } from "../src/core/migrate";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "octx1013-migrate-schema-"));
  roots.push(root);
  return root;
}

function write(root: string, relPath: string, content: string): void {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const read = (root: string, relPath: string): string => readFileSync(join(root, relPath), "utf8");

describe("OCTX-1013: migrate rewrites only real $schema values, not text that looks like one", () => {
  test("a JSON file with $schema text in string values stays valid and unchanged there while its real key is adjusted", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const text = "# yaml-language-server: $schema=../.lore/schemas/x.json\\ntitle: x";
    const unquoted = "$schema: ../.lore/schemas/x.json\\ntitle: y";
    const docsBefore = `{"$schema": "../.lore/schemas/x.json", "modeline": "${text}", "unquoted": "${unquoted}"}\n`;
    const loreBefore = `{"$schema": "../.lore/schemas/x.json", "modeline": "${text}", "unquoted": "${unquoted}"}\n`;
    write(root, "docs/data.json", docsBefore);
    write(root, ".lore/data.json", loreBefore);

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    const parsedText = "# yaml-language-server: $schema=../.lore/schemas/x.json\ntitle: x";
    const parsedUnquoted = "$schema: ../.lore/schemas/x.json\ntitle: y";
    const docsAfter = read(root, "docs/data.json");
    const docsParsed = JSON.parse(docsAfter) as Record<string, string>;
    expect(docsParsed["$schema"]).toBe("../.opum/context/schemas/x.json");
    expect(docsParsed.modeline).toBe(parsedText);
    expect(docsParsed.unquoted).toBe(parsedUnquoted);
    expect(docsAfter).toBe(
      `{"$schema": "../.opum/context/schemas/x.json", "modeline": "${text}", "unquoted": "${unquoted}"}\n`,
    );

    expect(existsSync(join(root, ".lore"))).toBe(false);
    const loreAfter = read(root, ".opum/context/data.json");
    const loreParsed = JSON.parse(loreAfter) as Record<string, string>;
    expect(loreParsed["$schema"]).toBe("schemas/x.json");
    expect(loreParsed.modeline).toBe(parsedText);
    expect(loreParsed.unquoted).toBe(parsedUnquoted);
  });

  test("YAML and YML files keep a double-quoted text holding \\n while their comment line and key are adjusted", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const before = [
      "# yaml-language-server: $schema=../.lore/schemas/x.json",
      'text: "line $schema=../.lore/schemas/x.json\\nmore"',
      'other: "$schema: ../.lore/schemas/x.json\\nmore"',
      "$schema: ../.lore/schemas/x.json",
      "- $schema: ../.lore/schemas/x.json",
      "",
    ].join("\n");
    for (const name of ["page.yaml", "page.yml"]) write(root, `docs/${name}`, before);

    await migrateDataDirectory(root, { dryRun: false });

    const after = [
      "# yaml-language-server: $schema=../.opum/context/schemas/x.json",
      'text: "line $schema=../.lore/schemas/x.json\\nmore"',
      'other: "$schema: ../.lore/schemas/x.json\\nmore"',
      "$schema: ../.opum/context/schemas/x.json",
      "- $schema: ../.opum/context/schemas/x.json",
      "",
    ].join("\n");
    expect(read(root, "docs/page.yaml")).toBe(after);
    expect(read(root, "docs/page.yml")).toBe(after);
  });

  test("a TOML file keeps a double-quoted text holding \\n while its comment line and key are adjusted", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const before = [
      "# yaml-language-server: $schema=../.lore/schemas/x.json",
      'text = "line $schema=../.lore/schemas/x.json\\nmore"',
      'other = "$schema: ../.lore/schemas/x.json\\nmore"',
      '"$schema" = "../.lore/schemas/x.json"',
      "",
    ].join("\n");
    write(root, "docs/page.toml", before);

    await migrateDataDirectory(root, { dryRun: false });

    const after = [
      "# yaml-language-server: $schema=../.opum/context/schemas/x.json",
      'text = "line $schema=../.lore/schemas/x.json\\nmore"',
      'other = "$schema: ../.lore/schemas/x.json\\nmore"',
      '"$schema" = "../.opum/context/schemas/x.json"',
      "",
    ].join("\n");
    expect(read(root, "docs/page.toml")).toBe(after);
  });

  test("a Markdown page keeps unquoted $schema text in running text, adjusts its front matter comment and quoted $schema keys in running text and a code example", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const before = [
      "---",
      "type: Story",
      "# yaml-language-server: $schema=../.lore/schemas/x.json",
      "title: One",
      "---",
      "See $schema=../.lore/schemas/x.json in the middle of a line.",
      'And "$schema": "../.lore/schemas/x.json" in running text.',
      "```json",
      '{"$schema": "../.lore/schemas/x.json"}',
      "```",
      "",
    ].join("\n");
    write(root, "docs/page.md", before);

    await migrateDataDirectory(root, { dryRun: false });

    const after = [
      "---",
      "type: Story",
      "# yaml-language-server: $schema=../.opum/context/schemas/x.json",
      "title: One",
      "---",
      "See $schema=../.lore/schemas/x.json in the middle of a line.",
      'And "$schema": "../.opum/context/schemas/x.json" in running text.',
      "```json",
      '{"$schema": "../.opum/context/schemas/x.json"}',
      "```",
      "",
    ].join("\n");
    expect(read(root, "docs/page.md")).toBe(after);
  });

  test("a double-quoted $schema colon key and value is adjusted anywhere on a YAML line while double-quoted text holding \\n stays unchanged", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const before = [
      'settings: {"$schema": "../.lore/schemas/x.json"}',
      'text: "line $schema=../.lore/schemas/x.json\\nmore"',
      'other: "$schema: ../.lore/schemas/x.json\\nmore"',
      "",
    ].join("\n");
    write(root, "docs/page.yaml", before);

    await migrateDataDirectory(root, { dryRun: false });

    const after = [
      'settings: {"$schema": "../.opum/context/schemas/x.json"}',
      'text: "line $schema=../.lore/schemas/x.json\\nmore"',
      'other: "$schema: ../.lore/schemas/x.json\\nmore"',
      "",
    ].join("\n");
    expect(read(root, "docs/page.yaml")).toBe(after);
  });
});

describe("OCTX-1013: migrate adjusts each $schema reference once in non-JSON files", () => {
  test("a single-quoted $schema colon key is adjusted at the start of a line, for every form of its value", async () => {
    const root = fixture();
    write(root, ".lore/config.toml", 'root = "docs"\n');
    const page = (path: string): string =>
      `'$schema': ${path}\nlist:\n  - '$schema': '${path}'\n  - '$schema' : "${path}"\ntext: "say '$schema': ../.lore/x"\n`;
    write(root, "docs/data.yaml", page("../.lore/schemas/x.json"));

    const report = await migrateDataDirectory(root, { dryRun: false });

    expect(report.outcome).toBe("migrated");
    const text = "text: \"say '$schema': ../.lore/x\"\n";
    expect(read(root, "docs/data.yaml")).toBe(
      page("../.opum/context/schemas/x.json").replace(/text: .*\n/u, () => text),
    );
  });

  const root = join(tmpdir(), "octx1013-migrate-once");
  const from = join(root, ".lore", "notes");
  const to = join(root, ".opum", "context", "notes");
  const location = { root, from, to };
  const slashed = (value: string): string => value.replaceAll("\\", "/");
  const legacyRoot = slashed(join(root, ".lore"));
  const newRoot = slashed(join(root, ".opum", "context"));
  const sameFile = (oldValue: string, newValue: string): boolean => {
    const target = slashed(resolve(slashed(from), oldValue));
    const moved =
      target === legacyRoot || target.startsWith(`${legacyRoot}/`)
        ? `${newRoot}${target.slice(legacyRoot.length)}`
        : target;
    return slashed(resolve(slashed(to), newValue)) === moved;
  };
  const schemaValue = (line: string): string => {
    const match = /\$schema"?\s*:\s*("(?:[^"\\]|\\.)*"|[^}\s]+)/u.exec(line);
    if (match === null) throw new Error(`no $schema value in ${line}`);
    const raw = match[1] as string;
    return raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
  };
  const positions = [
    { name: "at the start of a line", before: "", after: "" },
    { name: "after - ", before: "- ", after: "" },
    { name: "after {", before: "{", after: "}" },
  ];
  const paths = [
    { name: "leaving .lore/", value: "../../schemas/own.json" },
    { name: "into .lore/schemas/", value: "../schemas/own.json" },
  ];

  for (const ext of ["yaml", "toml", "md"]) {
    const filePath = `.lore/notes/page.${ext}`;
    for (const position of positions) {
      for (const target of paths) {
        test(`${ext}: a double-quoted colon key ${position.name} matches the unquoted colon key with a path ${target.name}`, () => {
          const quoted = rewriteSchemaPaths(
            `${position.before}"$schema": "${target.value}"${position.after}`,
            location,
            filePath,
          );
          const plain = rewriteSchemaPaths(
            `${position.before}$schema: "${target.value}"${position.after}`,
            location,
            filePath,
          );

          expect(quoted.replace('"$schema"', "$schema")).toBe(plain);
          expect(sameFile(target.value, schemaValue(quoted))).toBe(true);
        });
      }
    }
    test(`${ext}: a text without a $schema key is unchanged`, () => {
      const text = 'title: "Page"\nnote: "nothing to adjust here"\n';
      expect(rewriteSchemaPaths(text, location, filePath)).toBe(text);
    });
  }
});
