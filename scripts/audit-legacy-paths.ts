#!/usr/bin/env bun
/**
 * Exhaustive legacy-path audit for src/ (OCTX-833).
 *
 * The predecessor's by-eye audit missed two builders that joined a `.lore/` literal raw
 * (`AgentProfile.path` and the snapshot scope layout); only CI caught the second one. This script
 * replaces the eye: it reads every reference to each named legacy path constant, and every string
 * literal that starts with `.lore/` or equals `.lore`, and classifies each one. Exit 1 on any
 * unwrapped path join.
 *
 * Usage: bun scripts/audit-legacy-paths.ts .
 *
 * Every occurrence of each named legacy path constant, and every string literal that starts with
 * `.lore/` or equals `.lore`, is classified:
 *   PATH            wrapped in dataPath()/rebaseDataPath(), or wrapped at its named consumer
 *   MESSAGE         display text only (comment prose, template/envelope text, generated prose)
 *   DEFINITION      the constant/literal's own declaration
 *   GUARD/RESOLVER  data-directory or legacy-write-guard policy code
 *   PLAN            the scaffold plan's legacy-relative entries, rebased wholesale
 *   REF             a git-archive path read by ref, not a working-tree join
 *   DEFAULT         a function default all production callers override with a resolved dir
 *   OUTPUT          the explorer's cwd-relative artifact default, not a data-directory path
 *   IMPORT          an import binding
 *   DEFECT          an unwrapped path join: the audit fails
 * The positive control is the total row count printed at the end. Exit 1 on any DEFECT.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.argv[2];
if (root === undefined) throw new Error("usage: bun scripts/audit-legacy-paths.ts <repo-root>");
const srcDir = join(root, "src");

const CONSTANTS = [
  "CONFIG_REL_PATH",
  "PROFILE_REL_PATH",
  "PROFILE_JSON_REL_PATH",
  "SCHEMAS_DIR",
  "AGENT_PROFILES_DIR",
  "SNAPSHOT_CACHE_REL_ROOT",
  "LADYBUG_CACHE_REL_ROOT",
  "TEMPLATES_DIR",
  "CUTOVER_DIR",
  "ARCHIVE_DIR",
  "STAGING_PARENT",
  "LEDGER_ROOT",
  "DEFAULT_EXPLORER_ARTIFACT_PATH",
  "PENDING_MIGRATION_REL_PATH",
  "APPLIED_MIGRATION_REL_PATH",
  "cacheRelRoot",
] as const;

const RESOLVER_FILES = new Set([
  "src/core/data-directory.ts",
  "src/core/legacy-write-guard.ts",
  "src/adapters/data-directory.ts",
]);

/** Sites that are wrapped, or not a data-directory path, with the evidence that proves it. */
const SITE_RULES: Readonly<Record<string, { classification: string; evidence: string }>> = {
  "src/core/workspace-retrieval.ts|.lore/cache/workspaces/1/${workspaceSegment}": {
    classification: "PATH",
    evidence: "wrapped at consumer: ladybug-lifecycle dataPath(root, options.cacheRelRoot)",
  },
  "src/core/ladybug-lifecycle.ts|cacheRelRoot": {
    classification: "PATH",
    evidence: "derived at ladybug-lifecycle.ts:179/420 through dataPath(root, ...)",
  },
  "src/core/ladybug-source.ts|PROFILE_REL_PATH": {
    classification: "PATH",
    evidence: "wrapped in readProfileInventory by dataPath(root, legacyPath)",
  },
  "src/core/ladybug-source.ts|PROFILE_JSON_REL_PATH": {
    classification: "PATH",
    evidence: "wrapped in readProfileInventory by dataPath(root, legacyPath)",
  },
  "src/core/workspace-retrieval.ts|cacheRelRoot": {
    classification: "PATH",
    evidence: "wrapped at consumer: ladybug-lifecycle dataPath(root, options.cacheRelRoot)",
  },
  "src/commands/explorer.ts|DEFAULT_EXPLORER_ARTIFACT_PATH": {
    classification: "OUTPUT",
    evidence: "explorer --out default, cwd-relative artifact, not the data directory",
  },
};

interface Regions {
  comments: Array<[number, number]>;
  strings: Array<[number, number]>;
}

/** Mark comment and string-literal regions so occurrences can be told apart. */
function scanRegions(text: string): Regions {
  const comments: Array<[number, number]> = [];
  const strings: Array<[number, number]> = [];
  let i = 0;
  let lineComment = -1;
  let blockComment = -1;
  let stringStart = -1;
  let quote: string | null = null;
  while (i < text.length) {
    const char = text[i];
    const next = text[i + 1];
    if (lineComment >= 0) {
      if (char === "\n") {
        comments.push([lineComment, i]);
        lineComment = -1;
      }
      i += 1;
      continue;
    }
    if (blockComment >= 0) {
      if (char === "*" && next === "/") {
        comments.push([blockComment, i + 2]);
        blockComment = -1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === quote) {
        strings.push([stringStart, i + 1]);
        quote = null;
        stringStart = -1;
      }
      i += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = i;
      i += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = i;
      i += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      stringStart = i;
      i += 1;
      continue;
    }
    i += 1;
  }
  if (lineComment >= 0) comments.push([lineComment, text.length]);
  return { comments, strings };
}

function within(regions: Array<[number, number]>, offset: number): boolean {
  return regions.some(([start, end]) => offset >= start && offset < end);
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

function lineTextAt(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  return text.slice(start, end === -1 ? text.length : end);
}

/** Character ranges of dataPath(...) / rebaseDataPath(...) calls. */
function wrapRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /\b(?:dataPath|rebaseDataPath)\s*\(/gu;
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    const open = text.indexOf("(", match.index);
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          ranges.push([open, i]);
          break;
        }
      }
    }
  }
  return ranges;
}

/** Character ranges of import statements. */
function importRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /^import\b/gmu;
  for (let match = re.exec(text); match !== null; match = re.exec(text)) {
    let depth = 0;
    let i = match.index;
    for (; i < text.length; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
      else if (text[i] === ";" && depth === 0) {
        ranges.push([match.index, i + 1]);
        break;
      }
    }
    re.lastIndex = i + 1;
  }
  return ranges;
}

/** Character range of buildScaffold's body, whose legacy literals are rebased wholesale. */
function planRange(text: string): [number, number] | null {
  const start = text.indexOf("export function buildScaffold");
  if (start === -1) return null;
  const end = text.indexOf("\n}\n", start);
  return [start, end === -1 ? text.length : end];
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }
  return files.sort();
}

interface Row {
  file: string;
  line: number;
  symbol: string;
  classification: string;
  evidence: string;
}

const rows: Row[] = [];
const files = walk(srcDir);

for (const file of files) {
  const rel = relative(root, file);
  const text = readFileSync(file, "utf8");
  const { comments, strings } = scanRegions(text);
  const wraps = wrapRanges(text);
  const imports = importRanges(text);
  const plan = rel === "src/core/scaffold.ts" ? planRange(text) : null;

  const classify = (offset: number, symbol: string, kind: "constant" | "literal"): Row => {
    const line = lineOf(text, offset);
    const lineText = lineTextAt(text, offset).trim();
    const row = (classification: string, evidence: string): Row => ({
      file: rel,
      line,
      symbol,
      classification,
      evidence,
    });

    if (within(comments, offset)) return row("MESSAGE", "comment prose");
    if (within(imports, offset)) return row("IMPORT", "import binding");
    if (RESOLVER_FILES.has(rel)) {
      if (kind === "constant" && new RegExp(`(?:const|readonly)\\s+${symbol}\\b`, "u").test(lineText)) {
        return row("DEFINITION", "declaration");
      }
      return row("GUARD/RESOLVER", "resolver/guard module");
    }
    if (kind === "constant" && new RegExp(`\\b(?:const|readonly)\\s+${symbol}\\b`, "u").test(lineText)) {
      return row("DEFINITION", "declaration");
    }
    if (kind === "literal" && /\b(?:const|readonly)\s+[A-Z0-9_]+\s*(?::[^=]+)?=/u.test(lineText)) {
      return row("DEFINITION", "literal declaration");
    }
    if (wraps.some(([start, end]) => offset >= start && offset < end)) {
      return row("PATH", "inside dataPath()/rebaseDataPath()");
    }
    const site = SITE_RULES[`${rel}|${symbol}`];
    if (site !== undefined) return row(site.classification, site.evidence);
    if (plan !== null && kind === "literal" && offset >= plan[0] && offset < plan[1]) {
      return row("PLAN", "scaffold plan entry, rebased wholesale by rebaseScaffoldPlan");
    }
    if (kind === "constant" && within(strings, offset)) return row("MESSAGE", "template/string display text");
    if (rel === "src/core/cross-ref.ts" && kind === "literal") {
      return row("REF", "git archive path read by ref");
    }
    if ((rel === "src/core/instructions.ts" || rel === "src/core/check.ts") && kind === "literal") {
      return row("MESSAGE", "generated instruction or hint prose");
    }
    if (kind === "literal" && /=== "|startsWith\("|\.at\(-2\) ===/u.test(lineText)) {
      return row("GUARD/RESOLVER", "legacy-name recognition in the data-directory policy");
    }
    if (
      (rel === "src/core/schema.ts" || rel === "src/core/scaffold.ts") &&
      symbol === "SCHEMAS_DIR" &&
      /:\s*string\s*=\s*SCHEMAS_DIR/u.test(lineText)
    ) {
      return row("DEFAULT", "emitSchemaFiles default; every production caller passes a resolved dir");
    }
    if (
      (rel === "src/core/schema.ts" || rel === "src/core/scaffold.ts") &&
      symbol === "SCHEMAS_DIR" &&
      /\?\?\s*SCHEMAS_DIR/u.test(lineText)
    ) {
      return row("DEFAULT", "emitSchemaFiles fallback; every production caller passes a resolved dir");
    }
    // A literal on a line that calls a filesystem/path function is a path expression, not prose,
    // even though the literal itself sits inside a string region.
    if (
      /\b(?:join|resolve|lstatSync|statSync|existsSync|readFileSync|writeFileSync|mkdirSync|readdirSync|rmSync|rmdirSync|openSync|chmodSync|readFile|writeFile|stat)\s*\(/u.test(
        lineText,
      )
    ) {
      return row("DEFECT", lineText);
    }
    if (within(strings, offset)) {
      return row("MESSAGE", kind === "literal" ? "string literal used as text" : "template/string display text");
    }
    if (/\b(?:path|hint|reason|message)\s*:/u.test(lineText)) {
      return row("MESSAGE", "error envelope field");
    }
    return row("DEFECT", lineText);
  };

  for (const name of CONSTANTS) {
    const re = new RegExp(`\\b${name}\\b`, "gu");
    for (let match = re.exec(text); match !== null; match = re.exec(text)) {
      rows.push(classify(match.index, name, "constant"));
    }
  }

  const literalRe = /(["'`])\.lore(?:\/[^"'`\n]*)?\1/gu;
  for (let match = literalRe.exec(text); match !== null; match = literalRe.exec(text)) {
    rows.push(classify(match.index, match[0].slice(1, -1), "literal"));
  }
}

const order = [
  "DEFECT",
  "PATH",
  "PLAN",
  "REF",
  "DEFAULT",
  "OUTPUT",
  "DEFINITION",
  "GUARD/RESOLVER",
  "IMPORT",
  "MESSAGE",
];
rows.sort(
  (a, b) =>
    order.indexOf(a.classification) - order.indexOf(b.classification) ||
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.symbol.localeCompare(b.symbol),
);

for (const row of rows) {
  console.log(`${row.classification}\t${row.file}:${row.line}\t${row.symbol}\t${row.evidence}`);
}

const counts = new Map<string, number>();
for (const row of rows) counts.set(row.classification, (counts.get(row.classification) ?? 0) + 1);
console.log("");
console.log(`files scanned: ${files.length}`);
console.log(`rows (positive control): ${rows.length}`);
for (const kind of order) {
  if (counts.has(kind)) console.log(`  ${kind}: ${counts.get(kind)}`);
}
process.exit(counts.get("DEFECT") === undefined ? 0 : 1);
