/**
 * okf-03-from-disk.test.ts — OKF 0.3 pages read from disk by whole commands (OCTX-954).
 *
 * The rule under test: a value of the wrong kind is kept as written, is absent where text is needed,
 * and is never converted and written somewhere else. Every case has its 0.2 counterpart, whose
 * output must not change.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAgent } from "../src/commands/agent";
import { applyAgentsBridge } from "../src/commands/agents";
import { runCheck } from "../src/commands/check";
import { type LinkOptions, runLink, runUnlink } from "../src/commands/link";
import { runOrphans } from "../src/commands/orphans";
import { CLAUDE_MD_REL_PATH } from "../src/core/agent-bridge";
import { loadBundle } from "../src/core/bundle";
import type { CheckFinding } from "../src/core/check";
import { buildExplorerSnapshot } from "../src/core/explorer";
import { buildGraphExport } from "../src/core/graph";
import { loadLadybugProjectionSource } from "../src/core/ladybug-source";
import { LoreError, WarningCollector } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, fakeAdapter, makeTask, supportOkf03 } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };

type Version = "0.2" | "0.3";

let root: string;
let restore: () => void;

beforeEach(() => {
  restore = supportOkf03();
  root = mkdtempSync(join(tmpdir(), "lore-okf-03-"));
});
afterEach(() => {
  restore();
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function bundle(version: Version): void {
  write(
    "docs/index.md",
    `---\ntype: Reference\ntitle: Root\ndescription: d\nsummary: s\nokf_version: "${version}"\n---\n# Root\n`,
  );
}

async function check(args: string[] = []): Promise<{ code: number; findings: CheckFinding[] }> {
  const stdout = capture();
  const code = await runCheck({
    root,
    output: JSON_CTX,
    args,
    stdout,
    stderr: capture(),
    adapter: fakeAdapter([makeTask("5")], { listTasks: "ok", probe: "ok" }),
    headCommitDate: () => "2026-12-22",
  });
  const { data } = JSON.parse(stdout.text()) as { data: { findings: CheckFinding[] } };
  return { code, findings: data.findings };
}

describe("lore link and unlink refuse a list they would have to convert", () => {
  const story = "---\ntype: Story\ndescription: d\nsummary: s\ntasks: 5\n---\n## Acceptance criteria\n\n- Works.\n";
  const adr =
    "---\ntype: ADR\ndescription: d\nsummary: s\ndecisions: 5\n---\n## Status\n\nx\n\n## Context\n\nx\n\n## Decision\n\nx\n\n## Consequences\n\nx\n";

  function options(args: string[]): LinkOptions {
    return {
      root,
      output: JSON_CTX,
      args,
      stdout: capture(),
      stderr: capture(),
      adapter: fakeAdapter([makeTask("x-1"), makeTask("5")]),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    };
  }

  const calls = [
    ["link", runLink, "docs/stories/a.md", story, ["stories/a", "x-1", "--no-back-ref"], "tasks"],
    ["unlink", runUnlink, "docs/stories/a.md", story, ["stories/a", "5", "--no-back-ref"], "tasks"],
    ["link --decision", runLink, "docs/adr/a.md", adr, ["adr/a", "--decision", "DEC-9", "--repo", "r"], "decisions"],
  ] as const;

  for (const [name, run, path, text, args, key] of calls) {
    test(`${name}: the command stops and the page keeps its bytes`, async () => {
      bundle("0.3");
      write(path, text);
      let error: unknown;
      try {
        await run(options([...args]));
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(LoreError);
      expect((error as LoreError).message).toBe(`\`${key}\` in ${path} is not a list of strings; nothing was changed`);
      expect(read(path)).toBe(text);
    });
  }
});

describe("lore agents", () => {
  const constitution = `---
type: Constitution
title: Rules
description: d
summary: s
version: 1.10
ratified: "2026-01-01"
last_amended: "2026-01-01"
amendment_authority: maintainers
---
# Rules

## Principles

### P1. Same output

Lore MUST give the same output.

Rationale: r.

Check: c.

## Governance

g

## Amendment log

a
`;

  function block(version: Version): string {
    bundle(version);
    write("docs/constitution.md", constitution);
    applyAgentsBridge({ root, force: false, check: false });
    return read(CLAUDE_MD_REL_PATH);
  }

  test("0.3 never writes the converted version into the managed block", () => {
    const text = block("0.3");
    expect(text).toContain("- **Constitution:** `docs/constitution.md`, version unset\n");
    expect(text).toContain("Lore MUST give the same output.");
  });

  // 0.2 refuses a numeric version when the page is validated, but the block reads the page unvalidated.
  test("0.2 keeps its output", () => {
    expect(block("0.2")).toContain("- **Constitution:** `docs/constitution.md`, version `1.1`\n");
  });
});

describe("lore agent context", () => {
  test("one scalar tag ranks a source like a list of one", async () => {
    bundle("0.3");
    const page = (tags: string): string =>
      `---\ntype: Reference\ntitle: Guide\ndescription: d\nsummary: s\n${tags}---\n# Guide\n\nThe same words.\n`;
    write("docs/guides/a.md", page(""));
    write("docs/guides/b.md", page("tags: zebra\n"));
    write(
      ".opum/context/agents/reader.toml",
      'schema_version = 1\nname = "reader"\ndescription = "Reads."\nkind = "specialist"\nmax_tokens = 4000\nsources = ["guides/a", "guides/b"]\n',
    );
    const stdout = capture();
    const args = ["context", "reader", "--task", "zebra"];
    expect(await runAgent({ root, output: JSON_CTX, args, stdout, stderr: capture() })).toBe(0);
    const { data } = JSON.parse(stdout.text()) as { data: { sections: { conceptId: string; score?: number }[] } };
    expect(data.sections[0]?.conceptId).toBe("guides/b");
    expect(data.sections[0]?.score).toBeGreaterThan(0);
  });
});

describe("the index source and the explorer", () => {
  const page =
    "---\ntype: Story\ntitle: 2026\ndescription: d\nsummary: s\ntags: a, b\nsupersedes: 5\ntasks: 5\n---\n## Acceptance criteria\n\n- Works.\n";

  test("0.3 keeps the frontmatter, draws no edge from a number and shows one tag", async () => {
    bundle("0.3");
    write("docs/stories/a.md", page);
    write("docs/stories/b.md", page.replace("tags: a, b", "tags: [x, 5]"));
    const source = await loadLadybugProjectionSource({
      root,
      ladybugVersion: "0.19.0",
      ladybugStorageVersion: "43",
      adapter: fakeAdapter([makeTask("5")], { listTasks: "ok" }),
      resolveGitCommit: () => "b".repeat(40),
    });
    expect(source.manifest.bundle.okfVersion).toBe("0.3");
    expect(source.authoredEdges).toEqual([]);
    const record = source.concepts.find((concept) => concept.id === "stories/a");
    expect(record?.frontmatter).toMatchObject({ title: 2026, tags: "a, b", supersedes: 5, tasks: 5 });

    const shown = buildExplorerSnapshot(source).facts.concepts;
    const fact = (id: string) => shown.find((concept) => concept.conceptId === id);
    expect(fact("stories/a")?.tags).toEqual(["a, b"]);
    expect(fact("stories/a")?.title).toBeNull();
    expect(fact("stories/b")?.tags).toEqual(["x"]);
  });
});

describe("numbers where a reference is needed", () => {
  const refs = "---\ntype: Metric\ndescription: d\nsummary: s\nsupersedes: 5\ntasks: 5\n---\n# M\n";

  test("0.3 gives no edge and one warning for each key; 0.2 keeps the converted edge", async () => {
    write("docs/m.md", refs);
    bundle("0.2");
    expect(buildGraphExport(loadBundle(join(root, "docs"))).edges.map((edge) => edge.target)).toEqual(["5"]);

    bundle("0.3");
    const warnings = new WarningCollector();
    const graph = loadBundle(join(root, "docs"), { warnings });
    expect(graph.state.okfVersion).toBe("0.3");
    expect(buildGraphExport(graph).edges).toEqual([]);
    for (const key of ["supersedes", "tasks"]) {
      expect(warnings.list().filter((warning) => warning.includes(`\`${key}\``))).toEqual([
        `\`${key}\` in m.md is malformed: expected text; the value is kept as written`,
      ]);
    }

    const { code, findings } = await check();
    expect(code).toBe(0);
    for (const key of ["supersedes", "tasks"]) {
      expect(findings.filter((finding) => finding.message.includes(`\`${key}\``))).toHaveLength(1);
    }
  });

  test("lore orphans reports no dangling link from a number in 0.3", async () => {
    write("docs/m.md", refs);
    const dangling = async (version: Version): Promise<unknown> => {
      bundle(version);
      const stdout = capture();
      const adapter = fakeAdapter([], { listTasks: "ok", probe: "ok" });
      await runOrphans({ root, output: JSON_CTX, args: [], stdout, stderr: capture(), adapter });
      return (JSON.parse(stdout.text()) as { data: { danglingLinks: unknown } }).data.danglingLinks;
    };
    expect(await dangling("0.2")).toEqual([{ concept: "m", task: "5" }]);
    expect(await dangling("0.3")).toEqual([]);
  });

  test("a numeric relation version is absent in 0.3 and converted in 0.2", () => {
    write(
      "docs/m.md",
      "---\ntype: Metric\ndescription: d\nsummary: s\nrelations:\n  - kind: requires\n    target: n.md\n    version: 1.10\n---\n# M\n",
    );
    write("docs/n.md", "---\ntype: Metric\ndescription: d\nsummary: s\nclaim_version: 1.10\n---\n# N\n");
    const relation = () =>
      buildGraphExport(loadBundle(join(root, "docs"))).edges.find((edge) => edge.kind === "requires");
    bundle("0.2");
    expect(relation()).toMatchObject({ version: "1.1", versionState: "current" });
    bundle("0.3");
    expect(relation()).toMatchObject({ versionState: "unversioned" });
    expect(relation()).not.toHaveProperty("version");
  });
});

describe("strict_types is a rule the project wrote", () => {
  const profile = (strict: boolean): string =>
    `[profile]\nname = "p"\nokf_version = "0.2"\nstrict_types = ${strict}\n\n[base.fields]\ntype = { required = true }\n\n[[types]]\nname = "Job"\n`;

  async function unknownTypes(strict: boolean, type: string): Promise<{ code: number; severities: string[] }> {
    bundle("0.3");
    write(".opum/context/profile.toml", profile(strict));
    write("docs/a.md", `---\ntype: ${type}\ndescription: d\n---\n# A\n`);
    const { code, findings } = await check();
    const own = findings.filter((finding) => finding.file === "a.md" && finding.rule === "unknown-type");
    return { code, severities: own.map((finding) => finding.severity) };
  }

  test("lore check refuses another spelling like any type the profile does not declare", async () => {
    for (const type of ["job", "Metric"]) {
      expect((await unknownTypes(true, type)).severities).toEqual(["error"]);
      expect((await unknownTypes(false, type)).severities).toEqual(["warning"]);
    }
    for (const type of ["Job", '"Job "']) {
      expect((await unknownTypes(true, type)).severities).toEqual([]);
    }
  });
});

describe("loadBundle", () => {
  test("a bundle of five 0.3 pages with odd values keeps all five", () => {
    bundle("0.3");
    write("docs/reference/generic.md", "---\ntype: reference\ndescription: Generic.\n---\n# Generic\n");
    write("docs/constitution.md", "---\ntype: Constitution\ndescription: Rules.\n---\n# Constitution\n");
    write("docs/reference/summary.md", "---\ntype: Reference\nsummary: 2026\n---\n# Summary\n");
    write(
      "docs/attested-computation/revenue.md",
      "---\ntype: Attested Computation\ndescription: Numbers.\nlore_task_status: maybe\n---\n# Computation\n",
    );
    write("docs/metric.md", "---\ntype: Metric\ntitle: 2026\ndescription: [x]\ntags: 42\nresource: 42\n---\n# M\n");
    const graph = loadBundle(join(root, "docs"));
    expect(graph.state).toEqual({ okfVersion: "0.3", source: "declared" });
    expect([...graph.concepts.keys()]).toEqual([
      "attested-computation/revenue",
      "constitution",
      "index",
      "metric",
      "reference/generic",
      "reference/summary",
    ]);
  });
});
