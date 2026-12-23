/**
 * OCTX-958: the pages a user is sent to from README name `opum-context` and only spell commands and
 * flags the manifest declares. A page added to README is checked with no test change; only the
 * named records are exempt, each with the reason it is out of scope here.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { nodeText, walkMdast } from "../src/core/bundle";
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

/** Former top-level command names and the commands that replaced them (they exist only via the alias). */
const FORMER_VERBS: ReadonlyMap<string, string> = new Map([
  ["context", "pack"],
  ["tasks", "rollup"],
]);

/**
 * Exact `context`/`tasks` code spans that name something else. Keyed by page, line, and an exact
 * anchor in that line, so a shifted line cannot silently inherit an exemption.
 */
interface FormerVerbException {
  readonly page: string;
  readonly line: number;
  readonly verb: string;
  readonly reason: string;
  readonly anchor: string;
}

const FORMER_VERB_EXCEPTIONS: readonly FormerVerbException[] = [
  {
    page: "docs/reference/cli-surface.md",
    line: 623,
    verb: "tasks",
    reason: "the JSON field in link.result",
    anchor: "payload carries `decisions` instead and `tasks` is `[]`",
  },
  {
    page: "docs/reference/cli-surface.md",
    line: 1128,
    verb: "context",
    reason: "the `agent context` subcommand",
    anchor: "`context` reserves space for metadata and mandatory pins",
  },
  {
    page: "docs/reference/cli-surface.md",
    line: 1136,
    verb: "context",
    reason: "the `agent context` subcommand",
    anchor: "**Every plain `context` pack is query-augmented (LCLI-575).**",
  },
  {
    page: "docs/reference/cli-surface.md",
    line: 1150,
    verb: "context",
    reason: "the `agent context` subcommand",
    anchor: "A `context` call naming a profile that",
  },
  {
    page: "docs/reference/cli-surface.md",
    line: 1170,
    verb: "context",
    reason: "the `agent context` subcommand",
    anchor: "block from, `context` adds that whole document to the pack",
  },
];

function isExternalUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");
}

function stripQueryAndFragment(url: string): string {
  const withoutFragment = url.split("#")[0] ?? "";
  return withoutFragment.split("?")[0] ?? "";
}

function looksLikeDocsMarkdownLink(url: string): boolean {
  return /(?:^|\/)docs\/[^?#]*\.md(?:[?#]|$)/.test(url.trim());
}

function normalizeDocPath(url: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(stripQueryAndFragment(url.trim()));
  } catch {
    return null;
  }
  const path = decoded.replace(/^(?:\.\/)+/, "");
  if (!/^docs\/.+\.md$/.test(path) || path.split("/").includes("..") || path.includes("\\")) return null;
  return path;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

interface ReadmeLinkScan {
  readonly pages: string[];
  readonly unplaced: string[];
}

/** Every README link of a docs/ page, read from the parsed tree including reference links. */
function readmeDocLinks(readme: string): ReadmeLinkScan {
  const tree = fromMarkdown(readme);
  const definitions = new Map<string, string>();
  const events: Array<{ readonly url: string } | { readonly ref: string }> = [];
  walkMdast(tree, (node) => {
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    } else if (node.type === "link") {
      events.push({ url: node.url });
    } else if (node.type === "linkReference") {
      events.push({ ref: node.identifier });
    }
  });

  const pages = new Set<string>();
  const unplaced: string[] = [];
  for (const event of events) {
    let url: string;
    if ("ref" in event) {
      const resolved = definitions.get(event.ref);
      if (resolved === undefined) {
        unplaced.push(`unresolved reference link: ${event.ref}`);
        continue;
      }
      url = resolved;
    } else {
      url = event.url;
    }
    if (isExternalUrl(url)) continue;
    const docPath = normalizeDocPath(url);
    if (docPath === null) {
      if (looksLikeDocsMarkdownLink(url)) unplaced.push(`cannot place docs link: ${url}`);
      continue;
    }
    if (isFile(join(ROOT, docPath))) {
      pages.add(docPath);
    } else {
      unplaced.push(`README links a docs page that does not exist: ${docPath}`);
    }
  }
  return { pages: [...pages].sort(), unplaced };
}

const MANAGED_BEGIN = /^<!--\s*lore:([a-z0-9-]+):begin\s*-->$/;
const MANAGED_END = /^<!--\s*lore:([a-z0-9-]+):end\s*-->$/;

interface CommandSource {
  readonly origin: string;
  readonly text: string;
  readonly line: number;
}

/**
 * Every command-bearing surface the test reads: fenced code-block lines, inline code spans, headings.
 * Taken from the parsed Markdown tree, so backticks pair as CommonMark pairs them; managed regions are
 * skipped structurally (root-level sentinel `html` nodes), not by a string pattern.
 */
function commandSources(doc: string): CommandSource[] {
  const tree = fromMarkdown(doc);
  const sources: CommandSource[] = [];
  const harvest = (node: Nodes): void => {
    walkMdast(node, (current) => {
      if (current.type === "inlineCode") {
        sources.push({ origin: "code span", text: current.value, line: current.position?.start.line ?? 0 });
      } else if (current.type === "code") {
        const start = current.position?.start.line ?? 0;
        for (const [index, line] of current.value.split("\n").entries()) {
          if (line.trim() !== "") sources.push({ origin: "code block", text: line, line: start + index });
        }
      } else if (current.type === "heading") {
        sources.push({ origin: "heading", text: nodeText(current), line: current.position?.start.line ?? 0 });
      }
    });
  };
  let managed: string | null = null;
  for (const child of tree.children) {
    if (child.type === "html") {
      const value = child.value.trim();
      if (managed === null) {
        const begin = MANAGED_BEGIN.exec(value);
        if (begin !== null) {
          managed = begin[1] ?? "";
          continue;
        }
      } else {
        const end = MANAGED_END.exec(value);
        if (end !== null && end[1] === managed) managed = null;
        continue;
      }
    }
    if (managed !== null) continue;
    harvest(child);
  }
  return sources;
}

const manifest = buildManifest();
const commandNames = new Set<string>(manifest.commands.map((command) => command.name));
const globalFlags = new Set<string>(manifest.globalFlags.map((flag) => flag.name));
const flagsByCommand = new Map<string, Set<string>>(
  manifest.commands.map((command) => [command.name, new Set(command.flags.map((flag) => flag.name))]),
);
const legacyVerbs = [...new Set([...commandNames, ...FORMER_VERBS.keys()])].sort((a, b) => b.length - a.length);
const CANONICAL = /(?<![\w@./:_-])opum-context(?![\w@-])(?!\/)(?!\.\w)/;
const LEGACY = new RegExp(`(?<![\\w@./:_-])lore(?=\\s+(?:(?:${legacyVerbs.join("|")})\\b|--|…|<))`);

interface PageResult {
  readonly commands: string[];
  readonly violations: string[];
}

function isExactedFormerVerb(page: string, source: CommandSource, lines: readonly string[]): boolean {
  return FORMER_VERB_EXCEPTIONS.some(
    (exception) =>
      exception.page === page &&
      exception.line === source.line &&
      exception.verb === source.text &&
      (lines[source.line - 1] ?? "").includes(exception.anchor),
  );
}

function checkPage(page: string, doc: string): PageResult {
  const commands: string[] = [];
  const violations: string[] = [];
  const lines = doc.split("\n");

  for (const source of commandSources(doc)) {
    if (source.origin === "code span") {
      const replacement = FORMER_VERBS.get(source.text);
      if (replacement !== undefined && !isExactedFormerVerb(page, source, lines)) {
        violations.push(`code span uses the former command name "${source.text}"; the command is "${replacement}"`);
      }
    }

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
const README_LINKS = readmeDocLinks(README);
const LINKED = README_LINKS.pages;
const CHECKED = LINKED.filter((page) => !RECORDS.has(page));

describe("OCTX-958: README-linked user pages name opum-context", () => {
  test("every README link to a docs page can be placed", () => {
    expect(README_LINKS.unplaced).toEqual([]);
    expect(LINKED.length).toBeGreaterThan(0);
  });

  test("every excluded record is still linked from README, with its reason", () => {
    for (const [page, reason] of RECORDS) {
      expect(reason.length).toBeGreaterThan(0);
      expect([page, LINKED.includes(page)]).toEqual([page, true]);
    }
  });

  for (const page of CHECKED) {
    test(`${page}`, () => {
      const doc = readFileSync(join(ROOT, page), "utf8");
      const fallbackLines = doc.split("\n").filter((line) => line.trim() === FALLBACK);
      expect(fallbackLines.length, `${page} must carry the fallback line exactly once`).toBe(1);

      const { commands, violations } = checkPage(page, doc);
      expect(violations).toEqual([]);
      if (page !== "docs/index.md") {
        expect(commands.length, `${page} yielded no command forms`).toBeGreaterThan(0);
      }
    });
  }
});

describe("OCTX-958: README links are read from the parsed Markdown tree", () => {
  test("./docs links, query strings, titles, and reference links all resolve", () => {
    const readme = [
      "[index](./docs/index.md)",
      "[surface](docs/reference/cli-surface.md?plain=1)",
      '[contract](docs/reference/cli-contract.md "CLI contract")',
      "[onboarding][onboarding]",
      "",
      '[onboarding]: ./docs/runbooks/agent-onboarding.md "Agent onboarding"',
    ].join("\n");
    expect(readmeDocLinks(readme)).toEqual({
      pages: [
        "docs/index.md",
        "docs/reference/cli-contract.md",
        "docs/reference/cli-surface.md",
        "docs/runbooks/agent-onboarding.md",
      ],
      unplaced: [],
    });
  });

  test("a docs link the scan cannot place is reported", () => {
    for (const readme of [
      "[missing](docs/reference/no-such-page.md)",
      "[missing](./docs/reference/no-such-page.md?plain=1)",
      "[escape](../docs/index.md)",
      "[broken][missing-reference]\n\n[missing-reference]: docs/reference/no-such-page.md",
    ]) {
      const scan = readmeDocLinks(readme);
      expect(scan.pages).toEqual([]);
      expect(scan.unplaced.length).toBeGreaterThan(0);
    }
  });
});

describe("OCTX-958: parsed Markdown keeps every backtick pair", () => {
  const fixtures = [
    {
      name: "managed-block sentinels in adjacent code spans",
      doc: ["Use `<!-- lore:tasks:begin -->` /", "`<!-- lore:tasks:end -->` then `opum-context bogus`."].join("\n"),
    },
    {
      name: "a double-backtick span",
      doc: "Write `` `Promise<T>` `` and then `opum-context bogus`.",
    },
    {
      name: "cli-surface's escaped double-backtick span",
      doc: "inline markdown (`` \\ ` * _ [ ] < > & ! | ~ ``) then `opum-context bogus`.",
    },
  ];
  for (const fixture of fixtures) {
    test(`a wrong command after ${fixture.name} is still read`, () => {
      const { violations } = checkPage("test/fixture.md", fixture.doc);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('command "bogus" is not declared by the manifest');
    });
  }

  test("a bare former command verb is a violation", () => {
    const { violations } = checkPage("test/fixture.md", "Run `graph`, `context`, or `tasks`.");
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain('former command name "context"');
    expect(violations[1]).toContain('former command name "tasks"');
  });
});

describe("OCTX-958: former-verb exceptions are exact", () => {
  for (const exception of FORMER_VERB_EXCEPTIONS) {
    test(`${exception.page}:${exception.line} ${exception.verb} (${exception.reason})`, () => {
      const doc = readFileSync(join(ROOT, exception.page), "utf8");
      const line = doc.split("\n")[exception.line - 1] ?? "";
      expect(line).toContain(exception.anchor);
      const matching = commandSources(doc).filter(
        (source) => source.origin === "code span" && source.line === exception.line && source.text === exception.verb,
      );
      expect(matching).toHaveLength(1);
    });
  }
});
