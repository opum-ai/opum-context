/**
 * okf-03-version-everywhere.test.ts — OKF 0.3 slice H3a: every reader and writer follows the
 * version of the bundle (OCTX-954).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoverAgentGovernanceDocs, readAgentGovernance } from "../src/commands/agent-governance";
import { runBacklog } from "../src/commands/backlog";
import { runCheck } from "../src/commands/check";
import { applyScaffold } from "../src/commands/scaffold";
import { runSync } from "../src/commands/sync";
import { buildGraph, loadBundleState } from "../src/core/bundle";
import { bodyText } from "../src/core/check";
import { parseConcept } from "../src/core/concept";
import { EXPECTED_LADYBUG_STORAGE_VERSION, EXPECTED_LADYBUG_VERSION } from "../src/core/ladybug-native";
import {
  loadLadybugProjectionFreshness,
  loadLadybugProjectionSource,
  prepareLadybugProjectionSource,
} from "../src/core/ladybug-source";
import { DEFAULT_OKF_VERSION, snapshotBundleState } from "../src/core/okf-version";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { buildProjection } from "../src/core/projection";
import { validateFrontmatter } from "../src/core/schema";
import { buildRepositoryRetainedSnapshot } from "../src/core/snapshot";
import { hasTaskLinks } from "../src/core/task-read";
import { validateConceptText } from "../src/core/validate";
import type { WorkspaceManifest } from "../src/core/workspace-contract";
import { buildWorkspaceProjection } from "../src/core/workspace-projection";
import { LoreError, WarningCollector } from "../src/errors";
import { VERSION } from "../src/meta";
import type { OutputContext } from "../src/output";
import { capture, cleanGitSpawn, concept, fakeAdapter, supportOkf03 } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const V3_PROFILE = profileForBundle(defaultProfile(), V3);
const V2_PROFILE = profileForBundle(defaultProfile(), V2);
const JSON_CTX: OutputContext = { mode: "json", color: false };

let root: string;
let restore: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-okf-03-everywhere-"));
  restore = supportOkf03();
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

function root03(typed = false): string {
  return `---\n${typed ? "type: Reference\n" : ""}okf_version: "0.3"\ntitle: Root\ndescription: Root.\n${typed ? "summary: Root.\n" : ""}---\n# Root\n\n<!-- lore:index:begin -->\n<!-- lore:index:end -->\n`;
}

async function checkFindings(): Promise<Array<{ severity: string; rule: string; file: string; message: string }>> {
  const stdout = capture();
  await runCheck({
    root,
    output: JSON_CTX,
    args: ["--as-of", "2026-12-30T00:00:00Z"],
    stdout,
    stderr: capture(),
    adapter: fakeAdapter([], { listTasks: "ok", probe: "ok" }),
    headCommitDate: () => "2026-12-22",
  });
  return (
    JSON.parse(stdout.text()) as {
      data: { findings: Array<{ severity: string; rule: string; file: string; message: string }> };
    }
  ).data.findings;
}

describe("sync and check agree on index lines in 0.3", () => {
  test("sync writes described index lines and check reports no drift", async () => {
    write("docs/index.md", root03(true));
    write("docs/stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X desc.\nsummary: X sum.\n---\n# X\n");
    const stdout = capture();
    const code = await runSync({
      root,
      output: JSON_CTX,
      args: [],
      stdout,
      stderr: capture(),
      adapter: fakeAdapter([], { listTasks: "ok", probe: "ok" }),
      gitAdapter: { history: () => [] },
      resolveHead: () => "0".repeat(40),
      gitSpawn: cleanGitSpawn(),
      backend: "backlog",
    } as never);
    expect(code).toBe(0);
    expect(readFileSync(join(root, "docs/stories/index.md"), "utf8")).toContain("- [X](x.md) - X desc.");
    // Check runs with 0.3 still switched off: it must judge the declared 0.3 bundle by 0.3 rules,
    // or it reports drift that sync cannot repair.
    restore();
    restore = () => {};
    const findings = await checkFindings();
    expect(findings.filter((finding) => finding.rule === "index-drift")).toEqual([]);
  });

  test("check reports a stale 0.3 index line by 0.3 rules", async () => {
    restore();
    restore = () => {};
    write(
      "docs/index.md",
      '---\nokf_version: "0.3"\ntitle: Root\ndescription: Root.\n---\n# Root\n\n<!-- lore:index:begin -->\n- [stories](stories/index.md)\n<!-- lore:index:end -->\n',
    );
    write("docs/stories/x.md", "---\ntype: Reference\ntitle: X\ndescription: X desc.\nsummary: X sum.\n---\n# X\n");
    write("docs/stories/index.md", "# stories\n\n<!-- lore:index:begin -->\n- [X](x.md)\n<!-- lore:index:end -->\n");
    const findings = await checkFindings();
    expect(findings.filter((finding) => finding.rule === "index-drift").map((finding) => finding.file)).toEqual([
      "stories/index.md",
    ]);
    write(
      "docs/stories/index.md",
      "# stories\n\n<!-- lore:index:begin -->\n- [X](x.md) - X desc.\n<!-- lore:index:end -->\n",
    );
    expect((await checkFindings()).filter((finding) => finding.rule === "index-drift")).toEqual([]);
  });
});

describe("the bundle root index is read by the rules of the version it declares", () => {
  test("loadBundleState refuses a spaced 0.3 fence that hides its declared version", () => {
    write("docs/index.md", '--- \nokf_version: "0.3"\ntitle: Root\n---\n# Root\n');
    let caught: unknown;
    try {
      loadBundleState(join(root, "docs"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LoreError);
    const error = caught as LoreError;
    expect(error.type).toBe("validation");
    expect(`${error.message} ${error.hint ?? ""}`).toContain("space after `---`");
    expect(`${error.message} ${error.hint ?? ""}`).toContain("hides the declared version");
  });

  test("agent governance reads pages and the root index by the bundle version", () => {
    const constitution = (opening: string): string =>
      `${opening}\ntype: Constitution\ntitle: Rules\ndescription: Rules.\nversion: 1.10\nratified: "2026-01-01"\nlast_amended: "2026-01-01"\namendment_authority: maintainers\n---\n# Rules\n\n## Principles\n\n### P1. Same output\n\nLore MUST give the same output.\n\n## Governance\n\ng\n\n## Amendment log\n\na\n`;
    write("docs/index.md", root03());
    write("docs/constitution.md", constitution("\n---"));
    expect(readAgentGovernance(root)).toEqual([]);

    write("docs/index.md", '--- \nokf_version: "0.3"\ntitle: Root\ndescription: Root.\n---\n# Root\n');
    write("docs/constitution.md", constitution("---"));
    expect(discoverAgentGovernanceDocs(root).get("Constitution")?.okfVersion).toBe("0.1");

    write("docs/index.md", root03());
    rmSync(join(root, "docs/constitution.md"));
    write("docs/.hidden/constitution.md", constitution("---"));
    expect(readAgentGovernance(root)).toEqual([]);
  });

  test("the body fence scanner follows the version", () => {
    const spaced = "--- \ntype: Reference\n---\nBody\n";
    expect(bodyText(spaced, "0.3")).toBe(spaced);
    expect(bodyText("---\ntype: Reference\n---\nBody\n", "0.3")).toBe("Body\n");
    expect(bodyText("---\ntype: Reference\n---\nBody\n")).toBe("Body\n");
  });

  test("scaffold reads the on-disk tags timestamp by the bundle rules", () => {
    write("docs/index.md", root03());
    applyScaffold({
      root,
      target: "mkdocs",
      force: true,
      clock: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const tagsPath = join(root, "docs/tags.md");
    const generated = readFileSync(tagsPath, "utf8");
    writeFileSync(tagsPath, `\n${generated}`);
    let ticks = 0;
    let error: unknown;
    try {
      applyScaffold({
        root,
        target: "mkdocs",
        force: false,
        clock: () => {
          ticks++;
          return new Date("2026-06-01T00:00:00.000Z");
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("conflict");
    expect(ticks).toBe(1);
  });

  test("backlog adoption writes a 0.3 page with description", () => {
    write("docs/index.md", root03());
    const content = "Decision body.";
    const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
    write(
      "adoption.json",
      JSON.stringify({
        schema: "lore-backlog-adoption-source/1",
        repository: { id: "backlog-fixture", revision: "abc123" },
        migration: "fixture-migration",
        records: [
          { id: "DEC-1", type: "decision", path: "backlog/decisions/one.md", digest, title: "One decision", content },
        ],
      }),
    );
    const previewOut = capture();
    expect(
      runBacklog({
        root,
        output: JSON_CTX,
        args: ["adopt", "preview", "--manifest", "adoption.json"],
        stdout: previewOut,
      }),
    ).toBe(0);
    const digestValue = (JSON.parse(previewOut.text()) as { data: { approval: { digest: string } } }).data.approval
      .digest;
    expect(
      runBacklog({
        root,
        output: JSON_CTX,
        args: ["adopt", "apply", "--manifest", "adoption.json", "--approval-digest", digestValue],
        stdout: capture(),
      }),
    ).toBe(0);
    const written = readFileSync(join(root, "docs/adr/one-decision.md"), "utf8");
    expect(written).toContain("description: Adopted Backlog decision record DEC-1.\n");
    expect(written).not.toContain("summary:");
  });
});

describe("the stray fence check follows the version", () => {
  test("validate does not flag a spaced fence in a 0.3 body as a second frontmatter block", () => {
    const raw = "---\ntype: Reference\ndescription: d\n---\n--- \nmore: y\n---\nBody.\n";
    const three = validateConceptText("docs/reference/x.md", raw, V3_PROFILE, V3);
    expect(three.findings.filter((finding) => finding.message.includes("second frontmatter fence"))).toEqual([]);
    const two = validateConceptText("docs/reference/x.md", raw, V2_PROFILE, V2);
    expect(two.findings.filter((finding) => finding.message.includes("second frontmatter fence"))).toHaveLength(1);
  });
});

describe("toRefList follows the version of the bundle", () => {
  test("tasks: 5 is no task link in 0.3", () => {
    const pages = [concept("a.md", { type: "Arc", description: "d", tasks: 5 })];
    expect(hasTaskLinks(buildGraph(pages, V3, V3_PROFILE))).toBe(false);
    expect(hasTaskLinks(buildGraph(pages, V2, V2_PROFILE))).toBe(true);
  });

  function source(okfVersion: "0.2" | "0.3", taskRead: { status: "complete" } | { status: "not-configured" }) {
    const state = okfVersion === "0.3" ? V3 : V2;
    const profile = okfVersion === "0.3" ? V3_PROFILE : V2_PROFILE;
    const graph = buildGraph([concept("a.md", { type: "Metric", description: "d", tasks: 5 })], state, profile);
    const projection = buildProjection({
      graph,
      tasks: [],
      sourceAdapterVersion: null,
      docsRoot: "docs",
      okfVersion,
      exporterVersion: VERSION,
      gitCommit: null,
      generatedAt: null,
    });
    return prepareLadybugProjectionSource({
      projection,
      inventory: [],
      profileInventory: [],
      ladybugVersion: EXPECTED_LADYBUG_VERSION,
      ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
      loreVersion: VERSION,
      taskRead,
    });
  }

  test("a number in tasks is no link for a projection source or retained snapshot", () => {
    const notConfigured = source("0.3", { status: "not-configured" });
    const complete = source("0.3", { status: "complete" });
    expect(notConfigured.snapshotKey).toBe(complete.snapshotKey);
    expect(buildRepositoryRetainedSnapshot(notConfigured).tasksUnavailable).toBeUndefined();
    const two = source("0.2", { status: "not-configured" });
    expect(buildRepositoryRetainedSnapshot(two).tasksUnavailable).toBe(true);
  });

  test("a number in tasks is no link for a workspace projection", () => {
    const manifest: WorkspaceManifest = {
      schemaVersion: "lore-workspace-manifest/1",
      workspaceId: "fixture",
      members: [{ memberId: "alpha", locator: "members/alpha", displayName: "Alpha", expectedRef: "refs/heads/main" }],
      links: [],
    };
    const member = {
      memberId: "alpha",
      root: join(root, "alpha"),
      source: source("0.3", { status: "not-configured" }),
    };
    const projection = buildWorkspaceProjection(manifest, [member]);
    expect(projection.tasksUnavailableReason).toBeUndefined();
    expect(projection.graph.state).toEqual({
      okfVersion: DEFAULT_OKF_VERSION,
      source: "future-best-effort",
      declaredVersion: "workspace/1",
    });
  });

  test("a workspace snapshot keeps the default rules", () => {
    expect(snapshotBundleState("workspace/1")).toEqual({
      okfVersion: DEFAULT_OKF_VERSION,
      source: "future-best-effort",
      declaredVersion: "workspace/1",
    });
    expect(snapshotBundleState("0.3")).toEqual({ okfVersion: "0.3", source: "declared" });
    expect(snapshotBundleState("0.2")).toEqual({ okfVersion: "0.2", source: "declared" });
  });
});

describe("the alias guard says too large when size is the cause", () => {
  test("a plain frontmatter over the size limit says too large, not aliases", () => {
    const raw = `---\ntype: Reference\nx-example: ${"a".repeat(100_050)}\n---\nBody.\n`;
    let error: unknown;
    try {
      parseConcept("reference/large.md", raw, { profile: V3_PROFILE, bundleState: V3 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoreError);
    const message = (error as LoreError).message;
    expect(message).toContain("too large");
    expect(message).not.toMatch(/alias|anchor/i);
  });

  test("an expanding alias chain still says anchors/aliases", () => {
    const lines = ["type: Reference", 'a0: &a0 ["x"]'];
    for (let i = 1; i <= 18; i++) lines.push(`a${i}: &a${i} [*a${i - 1}, *a${i - 1}]`);
    const raw = `---\n${lines.join("\n")}\n---\nBody.\n`;
    let error: unknown;
    try {
      parseConcept("reference/bomb.md", raw, { profile: V3_PROFILE, bundleState: V3 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).message).toMatch(/anchors\/aliases would expand to over/);
  });
});

describe("non-text scalars never throw in 0.3", () => {
  const values: ReadonlyArray<readonly [string, string, unknown]> = [
    ["a number", "7", 7],
    ["a number with leading zeros", "007", 7],
    ["a boolean", "true", true],
    ["null", "null", null],
    ["a date", "2026-01-02", "2026-01-02"],
  ];
  for (const key of ["title", "description", "status", "tags"] as const) {
    for (const [label, yaml, parsed] of values) {
      test(`${key} as ${label}`, () => {
        const raw = `---\ntype: Reference\n${key}: ${yaml}\n---\n# Page\n`;
        const page = parseConcept("docs/a.md", raw, { profile: V3_PROFILE, bundleState: V3 });
        expect(page.frontmatter[key]).toEqual(parsed);
        const warnings = new WarningCollector();
        expect(() =>
          validateFrontmatter(page.frontmatter, { warnings, path: "docs/a.md", profile: V3_PROFILE, bundleState: V3 }),
        ).not.toThrow();
        const date = new Date("2026-01-02T00:00:00Z");
        expect(() =>
          validateFrontmatter(
            { type: "Reference", [key]: date },
            { warnings, path: "docs/a.md", profile: V3_PROFILE, bundleState: V3 },
          ),
        ).not.toThrow();
      });
    }
  }
});

describe("a Ladybug snapshot recorded for a 0.3 bundle as 0.2 is rebuilt", () => {
  function sourceFor(version: "0.2" | "0.3"): ReturnType<typeof prepareLadybugProjectionSource> {
    const state = version === "0.3" ? V3 : V2;
    const graph = buildGraph(
      [concept("a.md", { type: "Reference", title: "A", description: "A page." })],
      state,
      version === "0.3" ? V3_PROFILE : V2_PROFILE,
    );
    const projection = buildProjection({
      graph,
      tasks: [],
      sourceAdapterVersion: null,
      docsRoot: "docs",
      okfVersion: version,
      exporterVersion: VERSION,
      gitCommit: null,
      generatedAt: null,
    });
    return prepareLadybugProjectionSource({
      projection,
      inventory: [],
      profileInventory: [],
      ladybugVersion: EXPECTED_LADYBUG_VERSION,
      ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
      loreVersion: VERSION,
    });
  }

  test("a stored 0.2 source for a 0.3 bundle has different fingerprints and generation key", () => {
    const old = sourceFor("0.2");
    const current = sourceFor("0.3");
    expect(old.manifest.bundle.okfVersion).toBe("0.2");
    expect(current.manifest.bundle.okfVersion).toBe("0.3");
    expect(old.inputFingerprint).not.toBe(current.inputFingerprint);
    expect(old.sourceFingerprint).not.toBe(current.sourceFingerprint);
    expect(old.generationKey).not.toBe(current.generationKey);
  });

  test("the freshness probe agrees with the 0.3 source fingerprint", async () => {
    write("docs/index.md", root03());
    write("docs/a.md", "---\ntype: Reference\ntitle: A\ndescription: A page.\n---\nBody.\n");
    const options = {
      root,
      ladybugVersion: EXPECTED_LADYBUG_VERSION,
      ladybugStorageVersion: EXPECTED_LADYBUG_STORAGE_VERSION,
      adapter: fakeAdapter([], { listTasks: "ok" }),
      resolveGitCommit: () => null,
    };
    const source = await loadLadybugProjectionSource(options);
    const freshness = await loadLadybugProjectionFreshness(options);
    expect(source.manifest.bundle.okfVersion).toBe("0.3");
    expect(freshness.inputFingerprint).toBe(source.inputFingerprint);
  });
});
