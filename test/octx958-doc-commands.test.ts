/**
 * OCTX-958: the pages a user is sent to from README name `opum-context` and only spell commands and
 * flags the manifest declares. A page added to README is checked with no test change; only the
 * named records are exempt, each with the reason it is out of scope here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildManifest } from "../src/core/manifest";

const ROOT = join(import.meta.dir, "..");
const FALLBACK = "If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.";

/** Records README links that are deliberately not held to the user-page command rules. */
const RECORDS: ReadonlyMap<string, string> = new Map([
  ["docs/adr/0017-interactive-init-wizard-tty-gated.md", "an ADR"],
  ["docs/adr/index.md", "the ADR index"],
  ["docs/reference/architecture.md", "the architecture reference, out of scope"],
  ["docs/reference/backlog-cli-contract.md", "a backlog-* contract record"],
  ["docs/reference/backlog-json-schema.md", "a backlog-* schema record"],
  ["docs/reference/lore-cli-release-truth.md", "a release record"],
  ["docs/reference/mcp-tools.md", "the MCP tools reference, out of scope"],
  ["docs/runbooks/backlog-json-patch.md", "a backlog-* runbook record"],
  ["docs/specs/lore-design.md", "a spec"],
]);

/** The deferred, on-hold commands cli-surface documents that the shipped manifest does not declare. */
const DEFERRED = new Set(["publish", "mcp"]);

/** A README link target that is a docs/ page; fragments and query strings are dropped. */
function readmeDocLinks(readme: string): string[] {
  const links = new Set<string>();
  for (const match of readme.matchAll(/\]\((docs\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/g)) {
    if (match[1] !== undefined) links.add(match[1]);
  }
  return [...links].sort();
}

function stripManagedBlocks(doc: string): string {
  return doc.replace(/<!--\s*lore:[a-z0-9-]+:begin\s*-->[\s\S]*?<!--\s*lore:[a-z0-9-]+:end\s*-->/g, "");
}

/** Every command-bearing surface the test reads: fenced code-block lines, inline code spans, headings. */
function commandSources(doc: string): { origin: string; text: string }[] {
  const text = stripManagedBlocks(doc);
  const blocks: string[] = [];
  const prose = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_whole: string, body: string) => {
    blocks.push(body);
    return "\n";
  });
  const sources: { origin: string; text: string }[] = [];
  for (const block of blocks) {
    for (const line of block.split("\n")) {
      if (line.trim() !== "") sources.push({ origin: "code block", text: line });
    }
  }
  for (const match of prose.matchAll(/`([^`]+)`/gs)) {
    const span = match[1] ?? "";
    sources.push({ origin: "code span", text: span });
  }
  for (const line of prose.split("\n")) {
    if (/^#{1,6}\s/.test(line)) sources.push({ origin: "heading", text: line.replace(/`/g, "") });
  }
  return sources;
}

const manifest = buildManifest();
const commandNames = new Set<string>(manifest.commands.map((command) => command.name));
const globalFlags = new Set<string>(manifest.globalFlags.map((flag) => flag.name));
const flagsByCommand = new Map<string, Set<string>>(
  manifest.commands.map((command) => [command.name, new Set(command.flags.map((flag) => flag.name))]),
);
const legacyVerbs = [...new Set([...commandNames, "context", "tasks"])].sort((a, b) => b.length - a.length);
const CANONICAL = /(?<![\w@./:_-])opum-context(?![\w@-])(?!\/)(?!\.\w)/;
const LEGACY = new RegExp(`(?<![\\w@./:_-])lore(?=\\s+(?:(?:${legacyVerbs.join("|")})\\b|--|…|<))`);

interface PageResult {
  readonly commands: string[];
  readonly violations: string[];
}

function checkPage(doc: string): PageResult {
  const commands: string[] = [];
  const violations: string[] = [];

  for (const source of commandSources(doc)) {
    for (const legacy of source.text.matchAll(new RegExp(LEGACY.source, "g"))) {
      violations.push(`${source.origin} uses the old command name: ${legacy[0]}`);
    }

    for (const match of source.text.matchAll(new RegExp(CANONICAL.source, "g"))) {
      const start = (match.index ?? 0) + "opum-context".length;
      let after = source.text.slice(start);
      const next = after.search(CANONICAL);
      if (next >= 0) after = after.slice(0, next);
      const rest = after.replace(/^[\s`"'()[\]{},;:*_]+/, "");
      const token = rest.match(/^(--[a-zA-Z][a-zA-Z0-9-]*|<[^>]+>|…|[a-zA-Z][a-zA-Z0-9-]*)/)?.[1];
      // A bare `opum-context` (e.g. "every `opum-context` command", "(bin `opum-context`)") names
      // the program, not a command form.
      if (token === undefined) continue;

      const command = token.startsWith("--") || token.startsWith("<") || token === "…" ? undefined : token;
      const flags = [...rest.matchAll(/--[a-zA-Z][a-zA-Z0-9-]*/g)].map((flag) => flag[0].slice(2));
      const label = `${source.origin}: ${source.text.replace(/\s+/g, " ").trim()}`;

      if (command !== undefined) commands.push(command);

      // The deferred sections document commands that are explicitly on hold and absent from the
      // shipped manifest; they are still required to use the new name.
      if (command !== undefined && DEFERRED.has(command)) continue;

      if (command === undefined) {
        for (const flag of flags) {
          if (!globalFlags.has(flag)) violations.push(`${label}: undeclared global flag --${flag}`);
        }
        continue;
      }

      if (!commandNames.has(command)) {
        violations.push(`${label}: command "${command}" is not declared by the manifest`);
        continue;
      }
      const allowed = new Set([...globalFlags, ...(flagsByCommand.get(command) ?? [])]);
      for (const flag of flags) {
        if (!allowed.has(flag)) violations.push(`${label}: flag --${flag} is not declared for command "${command}"`);
      }
    }
  }

  return { commands, violations };
}

const README = readFileSync(join(ROOT, "README.md"), "utf8");
const LINKED = readmeDocLinks(README);
const CHECKED = LINKED.filter((page) => !RECORDS.has(page));

describe("OCTX-958: README-linked user pages name opum-context", () => {
  test("every excluded record is still linked from README, with its reason", () => {
    expect(LINKED.length).toBeGreaterThan(0);
    for (const [page, reason] of RECORDS) {
      expect(reason.length).toBeGreaterThan(0);
      expect([page, LINKED.includes(page)]).toEqual([page, true]);
    }
  });

  for (const page of CHECKED) {
    test(`${page}`, () => {
      const doc = readFileSync(join(ROOT, page), "utf8");
      const fallbackLines = doc.split("\n").filter((line) => line.trim() === FALLBACK);
      expect(fallbackLines.length).toBeLessThanOrEqual(1);

      const { commands, violations } = checkPage(doc);
      expect(violations).toEqual([]);
      if (page !== "docs/index.md") {
        expect(commands.length, `${page} yielded no command forms`).toBeGreaterThan(0);
      }
    });
  }
});
