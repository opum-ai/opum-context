import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runExport } from "../src/commands/export";
import { buildGraph, loadBundleState } from "../src/core/bundle";
import {
  DEFAULT_OKF_VERSION,
  declaresOkfPaths,
  isSupportedOkfVersion,
  KNOWN_OKF_VERSIONS,
  LEGACY_OKF_VERSION,
  OKF_CAPABILITIES,
  okfCapabilities,
  requireSupportedOkfVersion,
  resolveBundleState,
  SUPPORTED_OKF_VERSIONS,
  snapshotBundleState,
} from "../src/core/okf-version";
import { loadProfile } from "../src/core/profile";
import { buildScaffold } from "../src/core/scaffold";
import { exitCodeFor, LoreError, WarningCollector } from "../src/errors";
import { capture, fakeAdapter } from "./helpers";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-version-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

describe("OKF bundle-version negotiation", () => {
  test("a missing declaration is explicitly typed as legacy 0.1 without a new warning", () => {
    expect(resolveBundleState(null)).toEqual({
      state: { okfVersion: LEGACY_OKF_VERSION, source: "legacy-missing" },
      issues: [],
    });
  });

  test.each(["0.1", "0.2", "0.3"] as const)("a declared supported %s version is authoritative", (version) => {
    expect(resolveBundleState({ okf_version: version })).toEqual({
      state: { okfVersion: version, source: "declared" },
      issues: [],
    });
  });

  test("capability table is exact for 0.1, 0.2 and 0.3", () => {
    expect(KNOWN_OKF_VERSIONS).toEqual(["0.1", "0.2", "0.3"]);
    expect(Object.keys(OKF_CAPABILITIES)).toEqual(["0.1", "0.2", "0.3"]);
    expect(okfCapabilities("0.1")).toEqual({
      taskRollupField: "status",
      sourceReferences: false,
      attestedComputation: false,
      staleAfter: false,
      provenanceFields: false,
      lifecycleStatusOnEveryType: false,
      generatedProvenance: false,
      optionalFieldProblem: "error",
      yamlSchema: "json",
      exactFences: false,
      typelessFile: "error",
      reservedFilesAreConcepts: true,
      dotPathsAreBundle: true,
      pathFields: "lore-refs",
      staleAfterPrecision: "day",
      checksLogAndIndex: false,
      yaml11BooleanLint: "error",
      frontmatterWrites: "whole-block",
      logFormat: "folder",
      indexWithoutMarkers: "append",
      indexDescriptions: false,
      summaryKey: "summary",
      rootIndexHasType: true,
    });
    expect(okfCapabilities("0.2")).toEqual({
      taskRollupField: "lore_task_status",
      sourceReferences: true,
      attestedComputation: true,
      staleAfter: true,
      provenanceFields: true,
      lifecycleStatusOnEveryType: true,
      generatedProvenance: true,
      optionalFieldProblem: "error",
      yamlSchema: "json",
      exactFences: false,
      typelessFile: "error",
      reservedFilesAreConcepts: true,
      dotPathsAreBundle: true,
      pathFields: "lore-refs",
      staleAfterPrecision: "day",
      checksLogAndIndex: false,
      yaml11BooleanLint: "error",
      frontmatterWrites: "whole-block",
      logFormat: "folder",
      indexWithoutMarkers: "append",
      indexDescriptions: false,
      summaryKey: "summary",
      rootIndexHasType: true,
    });
    expect(okfCapabilities("0.3")).toEqual({
      taskRollupField: "lore_task_status",
      sourceReferences: true,
      attestedComputation: true,
      staleAfter: true,
      provenanceFields: true,
      lifecycleStatusOnEveryType: true,
      generatedProvenance: true,
      optionalFieldProblem: "warning",
      yamlSchema: "core",
      exactFences: true,
      typelessFile: "skip",
      reservedFilesAreConcepts: false,
      dotPathsAreBundle: false,
      pathFields: "okf-paths",
      staleAfterPrecision: "instant",
      checksLogAndIndex: true,
      yaml11BooleanLint: "warning",
      frontmatterWrites: "edited-keys",
      logFormat: "dated",
      indexWithoutMarkers: "leave",
      indexDescriptions: true,
      summaryKey: "description",
      rootIndexHasType: false,
    });
  });

  test("0.4 is unknown and read with 0.3 rules", () => {
    expect(KNOWN_OKF_VERSIONS).not.toContain("0.4");
    expect(SUPPORTED_OKF_VERSIONS).not.toContain("0.4");
    expect(isSupportedOkfVersion("0.4")).toBe(false);

    const resolved = resolveBundleState({ okf_version: "0.4" });
    expect(resolved.state).toEqual({
      okfVersion: "0.3",
      source: "future-best-effort",
      declaredVersion: "0.4",
    });
    expect(resolved.issues).toEqual([
      expect.objectContaining({ severity: "warning", message: expect.stringContaining("best-effort 0.3 semantics") }),
    ]);

    expect(() => requireSupportedOkfVersion("0.4", "profile.okf_version", "profile.toml")).toThrow(LoreError);
  });

  test("the default for new bundles is 0.2", () => {
    expect(DEFAULT_OKF_VERSION).toBe("0.2");
    expect(buildGraph([]).state.okfVersion).toBe("0.2");
  });

  test("an unknown version uses 0.3 rules", () => {
    const resolved = resolveBundleState({ okf_version: "0.4" });
    expect(resolved.state).toEqual({
      okfVersion: "0.3",
      source: "future-best-effort",
      declaredVersion: "0.4",
    });
    expect(resolved.issues).toEqual([
      expect.objectContaining({ severity: "warning", message: expect.stringContaining("best-effort 0.3 semantics") }),
    ]);
  });

  test.each([
    ["0.3.0", "0.3", true],
    ["0.4", "0.3", true],
    ["1.0", "0.3", true],
    ["v0.3", "0.3", true],
    ["0.2.0", "0.2", false],
    ["v0.2", "0.2", false],
    ["0.1.5", "0.2", false],
    ["draft", "0.2", false],
  ] as const)("unknown version %s takes %s rules and declaresOkfPaths=%s", (value, applied, okfPaths) => {
    const resolved = resolveBundleState({ okf_version: value });
    expect(resolved.state).toEqual({
      okfVersion: applied,
      source: "future-best-effort",
      declaredVersion: value,
    });
    expect(resolved.issues).toEqual([
      expect.objectContaining({
        severity: "warning",
        message: expect.stringContaining(`best-effort ${applied} semantics`),
      }),
    ]);
    expect(declaresOkfPaths(value)).toBe(okfPaths);
  });

  for (const [label, value] of [
    ["number", 0.2],
    ["null", null],
    ["empty string", ""],
    ["list", []],
    ["mapping", {}],
  ] as const) {
    test(`a malformed ${label} declaration is an error issue`, () => {
      const resolved = resolveBundleState({ okf_version: value });
      expect(resolved.issues).toEqual([expect.objectContaining({ severity: "error" })]);
    });
  }
});

describe("producer profile targets", () => {
  test.each(["0.1", "0.2", "0.3"] as const)("accepts supported target %s", (version) => {
    expect(requireSupportedOkfVersion(version, "profile.okf_version", "profile.toml")).toBe(version);
  });

  test("rejects an unsupported producer target as validation", () => {
    expect(() => requireSupportedOkfVersion("0.4", "profile.okf_version", "profile.toml")).toThrow(LoreError);
    try {
      requireSupportedOkfVersion("0.4", "profile.okf_version", "profile.toml");
    } catch (error) {
      expect((error as LoreError).type).toBe("validation");
      expect(exitCodeFor(error)).toBe(6);
      expect((error as LoreError).message).toContain('"0.1", "0.2", "0.3"');
    }
  });
});

describe("OKF version switch — cases", () => {
  const ROOT03 = '---\nokf_version: "0.3"\ntitle: Docs\ndescription: Root.\n---\n# Docs\n';
  const ROOT04 = '---\nokf_version: "0.4"\ntitle: Docs\ndescription: Root.\n---\n# Docs\n';

  test('root index "0.3": 0.3 rules, no warning', () => {
    const root = fixture({ "docs/index.md": ROOT03 });
    const warnings = new WarningCollector();
    const state = loadBundleState(join(root, "docs"), warnings);
    expect(state).toEqual({ okfVersion: "0.3", source: "declared" });
    expect(warnings.list()).toEqual([]);
    expect(okfCapabilities(state.okfVersion).pathFields).toBe("okf-paths");
  });

  test('root index "0.4": 0.3 rules, with a warning', () => {
    const root = fixture({ "docs/index.md": ROOT04 });
    const warnings = new WarningCollector();
    const state = loadBundleState(join(root, "docs"), warnings);
    expect(state).toEqual({ okfVersion: "0.3", source: "future-best-effort", declaredVersion: "0.4" });
    expect(warnings.list()).toEqual([expect.stringContaining('unsupported okf_version "0.4"')]);
    expect(warnings.list()[0]).toContain("best-effort 0.3 semantics");
    expect(okfCapabilities(state.okfVersion).pathFields).toBe("okf-paths");
  });

  test("root index 0.3 unquoted: error, exit 6", () => {
    const root = fixture({ "docs/index.md": "---\nokf_version: 0.3\ntitle: Docs\ndescription: Root.\n---\n# Docs\n" });
    let error: unknown;
    try {
      loadBundleState(join(root, "docs"));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
    expect(exitCodeFor(error)).toBe(6);
    expect((error as LoreError).message).toContain("must be a non-empty string, got number 0.3");
  });

  test('profile okf_version = "0.3" is accepted', () => {
    const root = fixture({
      ".opum/context/profile.toml":
        '[profile]\nname = "table"\nokf_version = "0.3"\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Widget"\n',
    });
    expect(loadProfile({ root }).okfVersion).toBe("0.3");
  });

  test('profile "0.4" exits 6', () => {
    const root = fixture({
      ".opum/context/profile.toml":
        '[profile]\nname = "table"\nokf_version = "0.4"\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "Widget"\n',
    });
    let error: unknown;
    try {
      loadProfile({ root });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe("validation");
    expect(exitCodeFor(error)).toBe(6);
    expect((error as LoreError).message).toContain('"0.1", "0.2", "0.3"');
  });

  test("init without a profile stays 0.2", () => {
    const plan = buildScaffold({ timestamp: "2026-12-22T00:00:00.000Z" });
    const rootIndex = plan.files.find((file) => file.path === "docs/index.md")?.contents ?? "";
    expect(rootIndex).toContain('okf_version: "0.2"');
    expect(DEFAULT_OKF_VERSION).toBe("0.2");
  });

  test("export --json of a 0.3 bundle says okfVersion 0.3 and projection 1.1", async () => {
    const root = fixture({
      "docs/index.md": ROOT03,
      "docs/reference/a.md": "---\ntype: Reference\ntitle: A\ndescription: A page.\n---\nBody.\n",
    });
    const stdout = capture();
    const code = await runExport({
      root,
      output: { mode: "json", color: false },
      args: [],
      stdout,
      stderr: capture(),
      adapter: fakeAdapter([], { listTasks: "ok" }),
      resolveGitCommit: () => null,
      generatedAt: null,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout.text()) as {
      kind: string;
      data: {
        projectionSchemaVersion: string;
        records: Array<{ record: string; bundle?: { okfVersion?: string } }>;
      };
    };
    expect(parsed.kind).toBe("projection.export");
    expect(parsed.data.projectionSchemaVersion).toBe("1.1");
    const manifest = parsed.data.records.find((record) => record.record === "manifest");
    expect(manifest?.bundle?.okfVersion).toBe("0.3");
  });

  test("a workspace snapshot keeps the default rules", () => {
    expect(snapshotBundleState("workspace/1")).toEqual({
      okfVersion: DEFAULT_OKF_VERSION,
      source: "future-best-effort",
      declaredVersion: "workspace/1",
    });
    expect(okfCapabilities(snapshotBundleState("workspace/1").okfVersion)).toEqual(OKF_CAPABILITIES["0.2"]);
  });
});
