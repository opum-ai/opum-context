import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckOptions, runCheck } from "../src/commands/check";
import { runValidate } from "../src/commands/validate";
import { hasDateSensitiveCheckRules } from "../src/core/check";
import { okfCapabilities } from "../src/core/okf-version";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { quoteSafetyFindings, type ValidateReport, validateConceptText, validateFiles } from "../src/core/validate";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const V1 = { okfVersion: "0.1", source: "declared" } as const;
const PROFILE3 = profileForBundle(defaultProfile(), V3);
const PROFILE2 = profileForBundle(defaultProfile(), V2);
const PROFILE1 = profileForBundle(defaultProfile(), V1);
const JSON_CTX: OutputContext = { mode: "json", color: false };

const ROOT03 = '---\nokf_version: "0.3"\n---\n# Docs\n';
const ROOT02 = '---\nokf_version: "0.2"\ntype: Reference\ntitle: Docs\nsummary: Root.\n---\n# Docs\n';
const PAGE03 = "---\ntype: Reference\ndescription: A page.\n---\nBody.\n";
const PAGE02 = "---\ntype: Reference\ntitle: Page\nsummary: A page.\n---\nBody.\n";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-validate-"));
  roots.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, contents);
  }
  return root;
}

function checkCommand(root: string, args: string[] = [], extra: Partial<CheckOptions> = {}) {
  const stdout = capture();
  const stderr = capture();
  const result = runCheck({
    root,
    output: { mode: "plain", color: false },
    args,
    stdout,
    stderr,
    headCommitDate: () => "2026-12-22",
    resolveHost: async () => ["93.184.216.34"],
    ...extra,
  });
  return { result, stdout, stderr };
}

async function runCheckCode(root: string, args: string[] = [], extra: Partial<CheckOptions> = {}) {
  const run = checkCommand(root, args, extra);
  return { code: await run.result, stdout: run.stdout.text(), stderr: run.stderr.text() };
}

function runValidateOn(root: string, args: string[] = []) {
  const stdout = capture();
  const stderr = capture();
  const code = runValidate({ root, output: JSON_CTX, args, stdout, stderr });
  const data = (JSON.parse(stdout.text()) as { data: ValidateReport }).data;
  return { code, data, stderr: stderr.text() };
}

describe("OCTX-954 E2 — validate page rules", () => {
  test("reserved files are not judged as concepts, but their text faults are errors", () => {
    const rootIndex = validateConceptText("docs/index.md", ROOT03, PROFILE3, V3);
    expect(rootIndex).toMatchObject({ skipped: true, ok: true });
    expect(rootIndex.findings).toEqual([]);
    for (const [path, raw, rule] of [
      ["docs/adr/index.md", "---\ntitle: Sub\n---\n# Sub\n", "index-format"],
      ["docs/log.md", "---\ntitle: Log\n---\n# Log\n", "log-format"],
    ] as const) {
      const report = validateConceptText(path, raw, PROFILE3, V3);
      expect(report.skipped).toBe(false);
      expect(report.ok).toBe(false);
      expect(report.findings).toEqual([{ severity: "error", rule, message: `${path} must not have frontmatter` }]);
    }
    const root = fixture({ "docs/index.md": ROOT03 });
    const plain = runValidateOn(root);
    expect(plain.code).toBe(EXIT_OK);
    expect(plain.data).toMatchObject({ errorCount: 0, warningCount: 0, skippedCount: 1 });
    expect(runValidateOn(root, ["--strict"]).code).toBe(EXIT_OK);
  });

  test("a reserved file's broken text is an error in validate and check", async () => {
    for (const [raw, message] of [
      ['---\nokf_version: "0.3"\ntitle: Docs\n', "has no closing --- line"],
      ['---\nokf_version: "0.3"\ntitle: One\ntitle: Two\n---\n# Docs\n', "not valid YAML"],
      ['---\nokf_version: "0.3"\ntitle: [open\n---\n# Docs\n', "not valid YAML"],
    ] as const) {
      const report = validateConceptText("docs/index.md", raw, PROFILE3, V3);
      expect(report.ok).toBe(false);
      expect(report.skipped).toBe(false);
      expect(report.findings).toEqual([
        { severity: "error", rule: "frontmatter", message: expect.stringContaining(message) },
      ]);
      const root = fixture({ "docs/index.md": raw, "docs/a.md": PAGE03 });
      const checked = await runCheckCode(root);
      expect(checked.code).toBe(EXIT_CODES.validation);
      expect(checked.stdout).toContain("error index.md [frontmatter]");
      expect(checked.stdout).toContain(message);
      const validated = runValidateOn(root);
      expect(validated.code).toBe(EXIT_CODES.validation);
      expect(validated.data.files.find((file) => file.path === "docs/index.md")?.findings[0]?.message).toContain(
        message,
      );
    }
    const nonMapping = validateConceptText("docs/index.md", "---\n- a\n---\n", PROFILE3, V3);
    expect(nonMapping.findings).toEqual([
      { severity: "error", rule: "frontmatter", message: "frontmatter in docs/index.md must be a YAML mapping" },
    ]);
    const subIndex = "---\ntitle: Sub\n";
    const logDuplicate = "---\ntitle: One\ntitle: Two\n---\n# Log\n";
    expect(validateConceptText("docs/adr/index.md", subIndex, PROFILE3, V3).findings[0]?.message).toContain(
      "has no closing --- line",
    );
    expect(validateConceptText("docs/log.md", logDuplicate, PROFILE3, V3).findings[0]?.message).toContain(
      "not valid YAML",
    );
    const root = fixture({
      "docs/index.md": ROOT03,
      "docs/adr/index.md": subIndex,
      "docs/log.md": logDuplicate,
      "docs/a.md": PAGE03,
    });
    const checked = await runCheckCode(root);
    expect(checked.code).toBe(EXIT_CODES.validation);
    expect(checked.stdout).toContain("error adr/index.md [frontmatter]");
    expect(checked.stdout).toContain("has no closing --- line");
    expect(checked.stdout).toContain("error log.md [frontmatter]");
    expect(checked.stdout).toContain("not valid YAML");
    expect(runValidateOn(root).code).toBe(EXIT_CODES.validation);
  });

  test("a page without type warns, exit 0", () => {
    const raw = "---\ntitle: Draft\n---\nBody.\n";
    const report = validateFiles([{ path: "docs/draft.md", raw }], undefined, PROFILE3, V3);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(1);
    expect(report.files[0]).toMatchObject({ skipped: false, ok: true });
    expect(report.files[0]?.findings).toEqual([
      {
        severity: "warning",
        rule: "not-a-concept",
        message: "docs/draft.md has no usable `type`, so it is not part of the bundle; add `type: …` or move the file",
      },
    ]);
    const root = fixture({ "docs/index.md": ROOT03, "docs/draft.md": raw });
    expect(runValidateOn(root).code).toBe(EXIT_OK);
    expect(runValidateOn(root, ["--strict"]).code).toBe(EXIT_OK);
  });

  test("a file without frontmatter warns", () => {
    const report = validateFiles([{ path: "docs/README.md", raw: "# Read me\n" }], undefined, PROFILE3, V3);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(1);
    expect(report.files[0]).toMatchObject({ skipped: false, ok: true });
    expect(report.files[0]?.findings[0]?.message).toContain("docs/README.md has no usable `type`");
    const root = fixture({ "docs/index.md": ROOT03, "docs/README.md": "# Read me\n" });
    expect(runValidateOn(root).code).toBe(EXIT_OK);
    expect(runValidateOn(root, ["--strict"]).code).toBe(EXIT_OK);
  });

  test("unknown status warns, exit 0", () => {
    const raw = "---\ntype: Reference\ndescription: A page.\nstatus: done\n---\nBody.\n";
    const report = validateFiles([{ path: "docs/a.md", raw }], undefined, PROFILE3, V3);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(1);
    expect(report.files[0]?.findings).toHaveLength(1);
    expect(report.files[0]?.findings[0]?.message).toContain("unknown `status`");
    const root = fixture({ "docs/index.md": ROOT03, "docs/a.md": raw });
    expect(runValidateOn(root).code).toBe(EXIT_OK);
  });

  test("an unquoted date is clean in 0.3 and a warning in 0.2", () => {
    const raw = "---\ntype: Reference\ndescription: A page.\nsummary: A page.\ntitle: 2026-06-21\n---\nBody.\n";
    const three = validateConceptText("docs/a.md", raw, PROFILE3, V3);
    expect(three.findings).toEqual([]);
    const two = validateConceptText("docs/a.md", raw, PROFILE2, V2);
    const dates = two.findings.filter((finding) => finding.rule === "quote-safety");
    expect(dates).toHaveLength(1);
    expect(dates[0]).toMatchObject({ severity: "warning", message: expect.stringContaining("2026-06-21") });
    expect(quoteSafetyFindings("---\ntitle: 2026-06-21\n---\n", "0.3")).toEqual([]);
  });

  test("an unquoted yes is a warning in 0.3 and an error in 0.2", () => {
    const raw = "---\ntype: Reference\ndescription: A page.\nsummary: A page.\ntitle: yes\n---\nBody.\n";
    const three = validateConceptText("docs/a.md", raw, PROFILE3, V3);
    expect(three.findings.filter((finding) => finding.rule === "quote-safety")).toEqual([
      {
        severity: "warning",
        rule: "quote-safety",
        message: expect.stringContaining("boolean to YAML 1.1"),
      },
    ]);
    const two = validateConceptText("docs/a.md", raw, PROFILE2, V2);
    expect(two.findings.filter((finding) => finding.rule === "quote-safety")).toEqual([
      {
        severity: "error",
        rule: "quote-safety",
        message: expect.stringContaining("boolean to YAML 1.1"),
      },
    ]);
  });

  test("on, off, y and n follow the same rule", () => {
    for (const value of ["on", "off", "y", "n"]) {
      const block = `---\ntitle: ${value}\n---\n`;
      expect(quoteSafetyFindings(block, "0.3")).toEqual([
        expect.objectContaining({ severity: "warning", rule: "quote-safety" }),
      ]);
      expect(quoteSafetyFindings(block, "0.2")).toEqual([
        expect.objectContaining({ severity: "error", rule: "quote-safety" }),
      ]);
    }
  });

  test("YAML indicators are a warning in 0.3 and stay errors in old bundles", async () => {
    for (const line of ["x-owner: &lead alice", "x-label: :foo"]) {
      const raw = `---\ntype: Reference\ndescription: A page.\n${line}\n---\nBody.\n`;
      const three = validateConceptText("docs/a.md", raw, PROFILE3, V3);
      expect(three.ok).toBe(true);
      expect(three.findings.filter((finding) => finding.rule === "quote-safety")).toEqual([
        expect.objectContaining({
          severity: "warning",
          rule: "quote-safety",
          message: expect.stringContaining("starts with the YAML indicator"),
        }),
      ]);
      const root3 = fixture({ "docs/index.md": ROOT03, "docs/a.md": raw });
      expect(runValidateOn(root3).code).toBe(EXIT_OK);
      const checked3 = await runCheckCode(root3);
      expect(checked3.code).toBe(EXIT_OK);
      expect(checked3.stdout).toContain("warning a.md [quote-safety]");

      for (const [state, profile] of [
        [V2, PROFILE2],
        [V1, PROFILE1],
      ] as const) {
        const report = validateConceptText("docs/a.md", raw, profile, state);
        expect(report.ok).toBe(false);
        expect(report.findings.filter((finding) => finding.rule === "quote-safety")[0]?.severity).toBe("error");
      }
      const root2 = fixture({ "docs/index.md": ROOT02, "docs/a.md": raw });
      expect(runValidateOn(root2).code).toBe(EXIT_CODES.validation);
      expect((await runCheckCode(root2)).code).toBe(EXIT_CODES.validation);
      const unversioned = validateConceptText("docs/a.md", raw, defaultProfile());
      expect(unversioned.findings.filter((finding) => finding.rule === "quote-safety")[0]?.severity).toBe("error");
    }
  });

  test("a missing closing fence is an error finding", () => {
    const raw = "---\ntype: Reference\ndescription: A page.\nsummary: A page.\n";
    const report = validateConceptText("docs/a.md", raw, PROFILE3, V3);
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      {
        severity: "error",
        rule: "frontmatter",
        message: expect.stringContaining("has no closing --- line"),
      },
    ]);
    const duplicate =
      "---\ntype: Reference\ndescription: A page.\nsummary: A page.\ntitle: one\ntitle: two\n---\nBody.\n";
    const duplicateReport = validateConceptText("docs/a.md", duplicate, PROFILE3, V3);
    expect(duplicateReport.ok).toBe(false);
    expect(duplicateReport.findings).toEqual([
      expect.objectContaining({
        severity: "error",
        rule: "frontmatter",
        message: expect.stringContaining("not valid YAML"),
      }),
    ]);
  });

  test("a block that is not a mapping is an error in 0.3", () => {
    const report = validateConceptText("docs/a.md", "---\n- a\n---\nBody.\n", PROFILE3, V3);
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      { severity: "error", rule: "frontmatter", message: "frontmatter in docs/a.md must be a YAML mapping" },
    ]);
    expect(validateConceptText("docs/a.md", "---\n- a\n---\nBody.\n", PROFILE2, V2).skipped).toBe(true);
  });

  test("a root index that opens with a space after --- warns under its own rule, and --strict fails", async () => {
    const raw = '--- \nokf_version: "0.3"\ntype: Reference\ntitle: Docs\nsummary: Root.\n---\n# Docs\n';
    const report = validateConceptText("docs/index.md", raw, PROFILE3, V3);
    expect(report).toMatchObject({ skipped: false, ok: true });
    expect(report.findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        rule: "opening-fence",
        message: expect.stringContaining("space after the opening ---"),
      }),
    ]);
    const root = fixture({ "docs/index.md": raw, "docs/a.md": PAGE03 });
    const validated = runValidateOn(root);
    expect(validated.code).toBe(EXIT_OK);
    expect(validated.data.warningCount).toBe(1);
    expect(runValidateOn(root, ["--strict"]).code).toBe(EXIT_CODES.validation);
    const checked = await runCheckCode(root);
    expect(checked.code).toBe(EXIT_OK);
    expect(checked.stdout).toContain("warning index.md [opening-fence]");
    expect(checked.stdout).toContain("space after the opening ---");
    expect((await runCheckCode(root, ["--strict"])).code).toBe(EXIT_CODES.validation);
  });

  test("a fence with a space after --- warns and names the space; a carriage return is allowed", async () => {
    const spaced = "--- \ntype: Reference\ndescription: A page.\n---\nBody.\n";
    const report = validateConceptText("docs/a.md", spaced, PROFILE3, V3);
    expect(report.ok).toBe(true);
    expect(report.skipped).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ severity: "warning", rule: "not-a-concept" });
    expect(report.findings[0]?.message).toContain("space after the opening ---");
    expect(report.findings[0]?.message).toContain('"--- "');

    const root = fixture({ "docs/index.md": ROOT03, "docs/a.md": spaced });
    const check = await runCheckCode(root);
    expect(check.code).toBe(EXIT_OK);
    expect(check.stdout).toContain("warning a.md [not-a-concept]");
    expect(check.stdout).toContain("space after the opening ---");

    const cr = "---\r\ntype: Reference\r\ndescription: A page.\r\n---\r\nBody.\r\n";
    const crReport = validateConceptText("docs/cr.md", cr, PROFILE3, V3);
    expect(crReport.findings).toEqual([]);
    expect(crReport.type).toBe("Reference");
    const loneCr = "---\rtype: Reference\rdescription: A page.\r---\rBody.\r";
    expect(validateConceptText("docs/cr.md", loneCr, PROFILE3, V3).findings).toEqual([]);
  });

  test("title: 007 does not throw in 0.3", () => {
    const raw = "---\ntype: Reference\ndescription: A page.\ntitle: 007\n---\nBody.\n";
    let report: ReturnType<typeof validateConceptText> | undefined;
    expect(() => {
      report = validateConceptText("docs/a.md", raw, PROFILE3, V3);
    }).not.toThrow();
    expect(report?.ok).toBe(true);
    expect(report?.findings.some((finding) => finding.severity === "error")).toBe(false);
  });

  test("a typeless page draws one warning in check and validate", async () => {
    const raw = "---\ntitle: Draft\n---\nBody.\n";
    const root = fixture({ "docs/index.md": ROOT03, "docs/draft.md": raw });
    const check = await runCheckCode(root);
    expect(check.code).toBe(EXIT_OK);
    expect(check.stdout.match(/warning draft\.md \[/g)).toHaveLength(1);
    expect(check.stdout).toContain("warning draft.md [not-a-concept]");
    expect(check.stdout).not.toContain("draft.md [frontmatter]");
    expect(runValidateOn(root).data.warningCount).toBe(1);
  });
});

describe("OCTX-954 E2 — corrections", () => {
  test("a malformed page and a broken profile reference are both reported", async () => {
    const root = fixture({
      "docs/index.md": ROOT03,
      "docs/area/good.md": PAGE03,
      "docs/other/bad.md": "---\ntype: Reference\ndescription: A page.\ntitle: [open\n---\nBody.\n",
      ".lore/agents/docs.toml":
        'schema_version = 1\nname = "docs"\ndescription = "Docs."\nkind = "specialist"\npinned = ["area/missing"]\n',
    });
    const whole = await runCheckCode(root);
    expect(whole.code).toBe(EXIT_CODES.validation);
    expect(whole.stdout).toContain("error other/bad.md [frontmatter]");
    expect(whole.stdout).toContain("agent-profile-reference");
    expect(whole.stdout).toContain('references missing concept "area/missing"');

    const folder = await runCheckCode(root, ["docs/area"]);
    expect(folder.code).toBe(EXIT_CODES.validation);
    expect(folder.stdout).toContain("agent-profile-reference");
    expect(folder.stdout).not.toContain("bad.md");
  });

  test("a malformed root index does not hide a broken profile reference", async () => {
    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\ntitle: [open\n---\n# Docs\n',
      "docs/area/good.md": PAGE03,
      ".lore/agents/docs.toml":
        'schema_version = 1\nname = "docs"\ndescription = "Docs."\nkind = "specialist"\npinned = ["area/missing"]\n',
    });
    for (const args of [[], ["docs/area"]]) {
      const run = await runCheckCode(root, args);
      expect(run.code).toBe(EXIT_CODES.validation);
      expect(run.stdout).toContain("error index.md [frontmatter]");
      expect(run.stdout).toContain("not valid YAML");
      expect(run.stdout).toContain("agent-profile-reference");
      expect(run.stdout).toContain('references missing concept "area/missing"');
    }
  });

  test("the bundle root search stops at the repository or the given root, never at /", async () => {
    const outer = mkdtempSync(join(tmpdir(), "lore-okf-validate-outer-"));
    roots.push(outer);
    const repo = join(outer, "repo");
    mkdirSync(join(repo, "sub"), { recursive: true });
    writeFileSync(join(outer, "index.md"), ROOT03);
    writeFileSync(join(outer, "target.md"), PAGE03);
    writeFileSync(join(repo, "sub", "a.md"), "---\ntype: Reference\ndescription: A page.\n---\n[root](/target.md)\n");

    const withoutRepository = await runCheckCode(repo, ["sub"]);
    expect(withoutRepository.stdout).toContain("error a.md [broken-link]");

    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    const repositoryBoundary = await runCheckCode(repo, ["sub"]);
    expect(repositoryBoundary.stdout).toContain("error a.md [broken-link]");

    writeFileSync(join(repo, "index.md"), ROOT03);
    writeFileSync(join(repo, "target.md"), PAGE03);
    const repositoryBundle = await runCheckCode(repo, ["sub"]);
    expect(repositoryBundle.code).toBe(EXIT_OK);
    expect(repositoryBundle.stdout).not.toContain("[broken-link]");
  });

  test("index drift is reported beside a typeless page in a 0.3 bundle", async () => {
    const root = fixture({
      "docs/index.md":
        '---\nokf_version: "0.3"\n---\n# Docs\n\n<!-- lore:index:begin -->\n- [Old](old.md)\n<!-- lore:index:end -->\n',
      "docs/page.md": PAGE03,
      "docs/notes.md": "---\ntitle: Notes\n---\nNo type.\n",
    });
    const run = await runCheckCode(root);
    expect(run.code).toBe(EXIT_CODES.validation);
    expect(run.stdout).toContain("error index.md [index-drift]");
  });

  test("check on a git-ignored folder inside a 0.3 bundle says why it checked 0 files", async () => {
    const root = fixture({
      "docs/index.md": ROOT03,
      "docs/ignored/page.md": PAGE03,
    });
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    writeFileSync(join(root, ".gitignore"), "docs/ignored/\n");
    const run = await runCheckCode(root, ["docs/ignored"]);
    expect(run.code).toBe(EXIT_OK);
    expect(run.stdout).toContain("0 files");
    expect(run.stderr).toContain("docs/ignored is git-ignored, so opum-context checked 0 files in it");
  });

  test("date-sensitive rules stay off on 0.1", () => {
    const file = {
      path: "reference/a.md",
      raw: "---\ntype: Reference\ndescription: A page.\nstale_after: 2026-01-01\n---\nBody.\n",
    };
    expect(okfCapabilities(V1.okfVersion).staleAfter).toBe(false);
    expect(hasDateSensitiveCheckRules([file], V1)).toBe(false);
  });

  test("a command on a bundle that declares 9.9 falls back to 0.3 with a warning", () => {
    const root = fixture({
      "docs/index.md": '---\nokf_version: "9.9"\ntype: Reference\ntitle: Docs\nsummary: Root.\n---\n# Docs\n',
      "docs/a.md": PAGE02,
    });
    const validate = runValidateOn(root);
    expect(validate.code).toBe(EXIT_OK);
    expect(validate.data.errorCount).toBe(0);
    expect(validate.stderr).toContain("unsupported okf_version");
  });
});

describe("OCTX-954 E2 — --as-of", () => {
  test("--as-of accepts a date-time with an offset", async () => {
    const root03 = fixture({ "docs/index.md": ROOT03, "docs/a.md": PAGE03 });
    const root02 = fixture({ "docs/index.md": ROOT02, "docs/a.md": PAGE02 });
    for (const [root, values] of [
      [root03, ["2026-12-30T00:00:00Z", "2026-12-30T01:00:00+01:00"]],
      [root02, ["2026-12-30T00:00:00Z", "2026-12-30T01:00:00+01:00"]],
    ] as const) {
      for (const value of values) {
        const run = await runCheckCode(root, ["--as-of", value]);
        expect(run.code).toBe(EXIT_OK);
        expect(run.stderr).not.toContain("--as-of must be");
      }
    }
  });

  test("--as-of refuses a date-time without an offset", () => {
    const root = fixture({ "docs/index.md": ROOT03, "docs/a.md": PAGE03 });
    let caught: unknown;
    try {
      checkCommand(root, ["--as-of", "2026-12-30T00:00:00"]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoreError);
    const error = caught as LoreError;
    expect(error.type).toBe("usage");
    expect(EXIT_CODES[error.type]).toBe(2);
    expect(error.message).toContain("date-time with an offset");
    expect(error.message).toContain('received "2026-12-30T00:00:00"');
  });
});

describe("OCTX-954 E2 — bundles the table has no row for", () => {
  test("a 0.3 folder below an older second bundle is judged as check judges it", async () => {
    const yes = PAGE02.replace("title: Page", "title: yes");
    const root = fixture({
      "docs/index.md": ROOT03,
      "packages/a/docs/index.md": "# Docs\n",
      "packages/a/docs/old.md": PAGE02,
      "packages/a/docs/vendor/index.md": ROOT03,
      "packages/a/docs/vendor/sub/index.md": "---\ntitle: X\n---\n# Sub\n",
      "packages/a/docs/vendor/page.md": yes,
    });
    const run = runValidateOn(root, ["packages/a/docs"]);
    expect(run.code).toBe(EXIT_OK);
    expect(run.data.files.flatMap((file) => file.findings.map((finding) => [file.path, finding.rule]))).toEqual([
      ["packages/a/docs/vendor/page.md", "quote-safety"],
    ]);
    const checked = await runCheckCode(root, ["packages/a/docs"]);
    expect(checked.code).toBe(EXIT_OK);
    expect(checked.stdout).toContain("warning vendor/page.md [quote-safety]");

    // The same text in the older bundle itself is judged by that bundle's own rules.
    writeFileSync(join(root, "packages/a/docs/old.md"), yes);
    expect(runValidateOn(root, ["packages/a/docs"]).code).toBe(EXIT_CODES.validation);
  });

  test.skipIf(process.platform === "win32")("a 0.3 root index linked inside its bundle is no fault", async () => {
    const root = fixture({ "docs/meta/root.md": ROOT03, "docs/a.md": PAGE03 });
    symlinkSync("meta/root.md", join(root, "docs", "index.md"), "file");
    const run = runValidateOn(root);
    expect([run.code, run.data.errorCount]).toEqual([EXIT_OK, 0]);
    expect((await runCheckCode(root)).code).toBe(EXIT_OK);
  });
});

// The table of every fault x arrangement x call is in okf-bundle-table.test.ts.
describe("OCTX-954 E2 — reserved files of a bundle at the repository's root", () => {
  test("invalid YAML in its docs/index.md is a finding of both commands", async () => {
    const root = fixture({
      "index.md": ROOT03,
      "docs/index.md": "---\ntitle: [open\n---\n# Docs\n",
      "docs/a.md": PAGE03,
    });
    for (const args of [[], ["docs"], ["."], ["docs/a.md"]]) {
      const run = runValidateOn(root, args);
      // One page is judged with its bundle's root index, and docs/index.md is not that here.
      const faulty = args[0] !== "docs/a.md";
      expect([args, run.code]).toEqual([args, faulty ? EXIT_CODES.validation : EXIT_OK]);
      expect(run.data.files.find((file) => file.path === "docs/index.md")?.findings).toEqual(
        faulty
          ? [{ severity: "error", rule: "frontmatter", message: expect.stringContaining("not valid YAML") }]
          : undefined,
      );
      if (faulty) {
        const checked = await runCheckCode(root, args);
        expect(checked.code).toBe(EXIT_CODES.validation);
        expect(checked.stdout).toContain("error docs/index.md [frontmatter]");
      }
    }
  });

  test("in a bundle rooted at the repository, docs/index.md is a sub-index", async () => {
    const root = fixture({ "index.md": ROOT03, "docs/index.md": "---\ntitle: X\n---\n# Docs\n" });
    for (const args of [["."], ["docs"]]) {
      const run = await runCheckCode(root, args);
      expect(run.code).toBe(EXIT_CODES.validation);
      expect(run.stdout).toContain("error docs/index.md [index-format]");
    }
    const validated = runValidateOn(root);
    expect(validated.code).toBe(EXIT_CODES.validation);
    expect(validated.data.files[0]?.findings[0]?.rule).toBe("index-format");
  });

  test("validate on one page names a malformed 0.3 root's fault", () => {
    const root = fixture({ "docs/index.md": '---\nokf_version: "0.3"\ntitle: [open\n---\n', "docs/a.md": PAGE03 });
    const run = runValidateOn(root, ["docs/a.md"]);
    expect(run.code).toBe(EXIT_CODES.validation);
    expect(run.data.files.find((file) => file.path === "docs/index.md")?.findings[0]?.message).toContain(
      "not valid YAML: ",
    );
  });
});

describe("OCTX-954 E2 — old bundles are judged as before", () => {
  const STALE_INDEX = "<!-- lore:index:begin -->\n<!-- lore:index:end -->\n";

  // The expected bytes are what the code of ce91cda prints for these fixtures.
  function oldRoot(frontmatterVersion: string): string {
    return `---\n${frontmatterVersion}type: Reference\ntitle: Docs\nsummary: Root.\n---\n# Docs\n\n${STALE_INDEX}`;
  }

  const DRIFT =
    "error index.md [index-drift]: the <!-- lore:index --> block is stale — run `opum-context sync` to regenerate it\n" +
    "2 files, 1 error, 0 warnings, 0 out-of-bundle links skipped\n";

  test("index drift is printed for 0.2, 0.1 and no version", async () => {
    for (const version of ['okf_version: "0.2"\n', 'okf_version: "0.1"\n', ""]) {
      const root = fixture({ "docs/index.md": oldRoot(version), "docs/a.md": PAGE02 });
      expect(await runCheckCode(root)).toEqual({ code: EXIT_CODES.validation, stdout: DRIFT, stderr: "" });
    }
  });

  test("an unquoted okf_version prints only its own error", async () => {
    const root = fixture({ "docs/index.md": oldRoot("okf_version: 0.2\n"), "docs/a.md": PAGE02 });
    expect(await runCheckCode(root)).toEqual({
      code: EXIT_CODES.validation,
      stdout:
        "error index.md [okf-version]: bundle-root index.md okf_version must be a non-empty string, got number 0.2\n" +
        "2 files, 1 error, 0 warnings, 0 out-of-bundle links skipped\n",
      stderr: "",
    });
  });

  test.skipIf(process.platform === "win32")("a symlinked 0.2 root index prints what it did", async () => {
    const root = fixture({
      "docs/meta/root.md": oldRoot('okf_version: "0.2"\n'),
      "docs/adr/index.md": "# ADRs\n\n<!-- lore:index:begin -->\n- [Old](old.md)\n<!-- lore:index:end -->\n",
      "docs/adr/0001-a.md": PAGE02,
      "docs/reference/bad.md": "---\ntype: Reference\ntitle: Bad\nsummary: Bad.\nstatus: archived\n---\n# Bad\n",
    });
    symlinkSync("meta/root.md", join(root, "docs", "index.md"), "file");
    expect(await runCheckCode(root)).toEqual({
      code: EXIT_CODES.validation,
      stdout:
        'error adr/index.md [broken-link]: link "old.md" points at "adr/old.md", which is not in the bundle\n' +
        'warning meta/root.md [frontmatter]: unknown key "okf_version" in docs/meta/root.md; preserved but not validated\n' +
        'error reference/bad.md [frontmatter]: invalid OKF lifecycle status in docs/reference/bad.md: (root): Invalid option: expected one of "draft"|"stable"|"deprecated" (got "archived")\n' +
        "4 files, 2 errors, 1 warning, 0 out-of-bundle links skipped\n",
      stderr: "warning: skipping symlink index.md: symlinks are not followed\n",
    });
  });
});
