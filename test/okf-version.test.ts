import { describe, expect, test } from "bun:test";
import { buildGraph } from "../src/core/bundle";
import {
  DEFAULT_OKF_VERSION,
  isSupportedOkfVersion,
  KNOWN_OKF_VERSIONS,
  LEGACY_OKF_VERSION,
  OKF_CAPABILITIES,
  okfCapabilities,
  requireSupportedOkfVersion,
  resolveBundleState,
  SUPPORTED_OKF_VERSIONS,
} from "../src/core/okf-version";
import { exitCodeFor, LoreError } from "../src/errors";

describe("OKF bundle-version negotiation", () => {
  test("a missing declaration is explicitly typed as legacy 0.1 without a new warning", () => {
    expect(resolveBundleState(null)).toEqual({
      state: { okfVersion: LEGACY_OKF_VERSION, source: "legacy-missing" },
      issues: [],
    });
  });

  test.each(["0.1", "0.2"] as const)("a declared supported %s version is authoritative", (version) => {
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

  test("0.3 is known but not supported", () => {
    expect(KNOWN_OKF_VERSIONS).toContain("0.3");
    expect(SUPPORTED_OKF_VERSIONS).not.toContain("0.3");
    expect(isSupportedOkfVersion("0.3")).toBe(false);

    const resolved = resolveBundleState({ okf_version: "0.3" });
    expect(resolved.state).toEqual({
      okfVersion: "0.2",
      source: "future-best-effort",
      declaredVersion: "0.3",
    });
    expect(resolved.issues).toEqual([
      expect.objectContaining({ severity: "warning", message: expect.stringContaining("best-effort 0.2 semantics") }),
    ]);

    expect(() => requireSupportedOkfVersion("0.3", "profile.okf_version", "profile.toml")).toThrow(LoreError);
  });

  test("the default for new bundles is 0.2", () => {
    expect(DEFAULT_OKF_VERSION).toBe("0.2");
    expect(buildGraph([]).state.okfVersion).toBe("0.2");
  });

  test("an unknown version falls back to 0.2", () => {
    const resolved = resolveBundleState({ okf_version: "0.4" });
    expect(resolved.state).toEqual({
      okfVersion: "0.2",
      source: "future-best-effort",
      declaredVersion: "0.4",
    });
    expect(resolved.issues).toEqual([
      expect.objectContaining({ severity: "warning", message: expect.stringContaining("best-effort 0.2 semantics") }),
    ]);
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
  test.each(["0.1", "0.2"] as const)("accepts supported target %s", (version) => {
    expect(requireSupportedOkfVersion(version, "profile.okf_version", "profile.toml")).toBe(version);
  });

  test("rejects an unsupported producer target as validation", () => {
    expect(() => requireSupportedOkfVersion("0.3", "profile.okf_version", "profile.toml")).toThrow(LoreError);
    try {
      requireSupportedOkfVersion("0.3", "profile.okf_version", "profile.toml");
    } catch (error) {
      expect((error as LoreError).type).toBe("validation");
      expect(exitCodeFor(error)).toBe(6);
      expect((error as LoreError).message).toContain('"0.1", "0.2"');
    }
  });
});
