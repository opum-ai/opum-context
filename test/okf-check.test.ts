import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckOptions, runCheck } from "../src/commands/check";
import { loadBundle, loadBundleState } from "../src/core/bundle";
import {
  type CheckInputFile,
  type CheckReport,
  checkBundle,
  hasDateSensitiveCheckRules,
  okfInstant,
} from "../src/core/check";
import { okfPathTarget } from "../src/core/okf-paths";
import { defaultProfile, profileForBundle } from "../src/core/profile";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import { fakeAdapter, makeTask } from "./helpers";

const V3 = { okfVersion: "0.3", source: "declared" } as const;
const V2 = { okfVersion: "0.2", source: "declared" } as const;
const PROFILE3 = profileForBundle(defaultProfile(), V3);

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "lore-okf-check-"));
  roots.push(root);
  return root;
}

function fixture(files: Record<string, string>): string {
  const root = makeRoot();
  for (const [rel, contents] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, contents);
  }
  return root;
}

function doc(path: string, frontmatter: string, body = ""): CheckInputFile {
  return { path, raw: `---\n${frontmatter}\n---\n${body}` };
}

function check(
  files: readonly CheckInputFile[],
  state: typeof V3 | typeof V2 = V3,
  options: Parameters<typeof checkBundle>[2] = {},
): CheckReport {
  return checkBundle(files, state, options);
}

function staleFiles(report: CheckReport) {
  return report.findings.filter((finding) => finding.rule === "stale-after");
}

describe("OCTX-954 E1 — OKF 0.3 bundle checks", () => {
  test("date-time stale_after is reported", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: 2026-12-30T12:00:00Z");
    expect(hasDateSensitiveCheckRules([file], V3)).toBe(true);
    expect(okfInstant("2026-12-30T12:00:00Z")).not.toBeNull();
    const report = check([file], V3, { asOf: "2026-12-30T12:00:00Z" });
    expect(staleFiles(report)).toEqual([
      {
        severity: "warning",
        rule: "stale-after",
        file: "reference/a.md",
        message: "content is stale: stale_after 2026-12-30T12:00:00Z has elapsed as of 2026-12-30T12:00:00Z",
      },
    ]);
    expect(staleFiles(check([file], V3, { asOf: "2026-12-30T11:59:59Z" }))).toEqual([]);
  });

  test("instants are compared across offsets", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: 2026-12-30T12:00:00Z");
    expect(staleFiles(check([file], V3, { asOf: "2026-12-30T13:00:00+01:00" }))).toHaveLength(1);
    expect(staleFiles(check([file], V3, { asOf: "2026-12-30T12:59:59+01:00" }))).toEqual([]);
  });

  test("a date-only stale_after is due at the start of its day", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: 2026-12-30");
    expect(staleFiles(check([file], V3, { asOf: "2026-12-30" }))).toHaveLength(1);
    expect(staleFiles(check([file], V3, { asOf: "2026-12-30T00:00:00Z" }))).toHaveLength(1);
    expect(staleFiles(check([file], V3, { asOf: "2026-12-29T23:59:59Z" }))).toEqual([]);
  });

  test("a missing target of each path field is reported", () => {
    const file = doc(
      "adr/a.md",
      [
        "type: Attested Computation",
        "runtime: bigquery",
        "superseded_by: /adr/sup.md",
        "resource: /adr/res.md",
        "sources:",
        "  - resource: /adr/src.md",
        "computation: /adr/comp.md",
        "executor:",
        "  resource: /adr/exec.md",
        "attester:",
        "  resource: /adr/att.md",
      ].join("\n"),
      "# Computation\n",
    );
    const report = check([file], V3, { availablePaths: new Set(["adr/a.md"]) });
    const byRule = (rule: string) => report.findings.filter((finding) => finding.rule === rule);
    expect(byRule("broken-path").map((finding) => finding.message)).toEqual([
      'superseded_by "/adr/sup.md" points at "adr/sup.md", which is not in the bundle',
      'resource "/adr/res.md" points at "adr/res.md", which is not in the bundle',
      'executor.resource "/adr/exec.md" points at "adr/exec.md", which is not in the bundle',
      'attester.resource "/adr/att.md" points at "adr/att.md", which is not in the bundle',
    ]);
    expect(byRule("broken-source").map((finding) => finding.message)).toEqual([
      'sources[0].resource "/adr/src.md" points at "adr/src.md", which is not in the bundle',
    ]);
    expect(byRule("broken-computation").map((finding) => finding.message)).toEqual([
      'computation path "/adr/comp.md" points at "adr/comp.md", which is not in the bundle',
    ]);
    expect(report.errorCount).toBe(0);
  });

  test("a bare path that exists at the root gets a hint", () => {
    const file = doc("adr/a.md", "type: Reference\nsources:\n  - resource: adr/b.md");
    const report = check([file], V3, { availablePaths: new Set(["adr/a.md", "adr/b.md"]) });
    expect(report.findings).toContainEqual({
      severity: "warning",
      rule: "broken-source",
      file: "adr/a.md",
      message:
        'sources[0].resource "adr/b.md" points at "adr/adr/b.md", which is not in the bundle; write /adr/b.md if you mean the bundle root',
    });
  });

  test("an outside path is never reported", () => {
    const file = doc("adr/a.md", "type: Reference\nresource: https://x\nsources:\n  - resource: ../../x.md");
    const report = check([file], V3, { availablePaths: new Set(["adr/a.md"]) });
    expect(report.findings).toEqual([]);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(0);
  });

  test("superseded_by without deprecated warns", () => {
    const stable = doc("adr/a.md", "type: Reference\nstatus: stable\nsuperseded_by: /adr/b.md");
    const deprecated = doc("adr/a.md", "type: Reference\nstatus: deprecated\nsuperseded_by: /adr/b.md");
    const options = { availablePaths: new Set(["adr/a.md", "adr/b.md"]) };
    expect(check([stable], V3, options).findings).toContainEqual({
      severity: "warning",
      rule: "supersession",
      file: "adr/a.md",
      message: 'superseded_by is set but status is "stable", not "deprecated"',
    });
    expect(check([deprecated], V3, options).findings.some((finding) => finding.rule === "supersession")).toBe(false);
  });

  test("log heading must be a date", () => {
    const folder = { path: "log.md", raw: "# Change log\n\n## docs/adr\n\nProse.\n" };
    const impossible = { path: "log.md", raw: "# Change log\n\n## 2026-02-30\n\nProse.\n" };
    for (const file of [folder, impossible]) {
      const errors = check([file], V3).findings.filter((finding) => finding.rule === "log-format");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.severity).toBe("error");
    }
  });

  test("log dates must be newest first", () => {
    const oldestFirst = {
      path: "log.md",
      raw: "# Change log\n\n## 2026-06-20\n\n- 2026-06-20T10:00:00Z abc `docs/adr` Old\n\n## 2026-06-22\n\n- 2026-06-22T10:00:00Z def `docs/adr` New\n",
    };
    const newestFirst = {
      path: "log.md",
      raw: "# Change log\n\n## 2026-06-22\n\n- 2026-06-22T10:00:00Z def `docs/adr` New\n\n## 2026-06-20\n\n- 2026-06-20T10:00:00Z abc `docs/adr` Old\n",
    };
    expect(check([oldestFirst], V3).findings).toContainEqual({
      severity: "warning",
      rule: "log-format",
      file: "log.md",
      message: "log.md date headings are not newest first: 2026-06-22 follows 2026-06-20",
    });
    expect(check([newestFirst], V3).findings).toEqual([]);
  });

  test("frontmatter in log.md is an error", () => {
    const file = {
      path: "log.md",
      raw: '---\nokf_version: "0.3"\n---\n# Change log\n\n## 2026-06-22\n',
    };
    const errors = check([file], V3).findings.filter((finding) => finding.rule === "log-format");
    expect(errors).toEqual([
      { severity: "error", rule: "log-format", file: "log.md", message: "log.md must not have frontmatter" },
    ]);
  });

  test("a computation needs a field or a fence under Computation", () => {
    const bare = doc(
      "attested-computation/a.md",
      "type: Attested Computation\nruntime: bigquery",
      "# Computation\n\nProse.\n",
    );
    expect(check([bare], V3).findings).toContainEqual({
      severity: "warning",
      rule: "broken-computation",
      file: "attested-computation/a.md",
      message: 'Attested Computation has no computation field and no fenced block under a "Computation" heading',
    });
    const fenced = doc(
      "attested-computation/a.md",
      "type: Attested Computation\nruntime: bigquery",
      "### Computation\n\n```sql\nselect 1\n```\n",
    );
    expect(check([fenced], V3).findings.filter((finding) => finding.rule === "broken-computation")).toEqual([]);
  });

  test("a padded opening fence does not stop the check", () => {
    for (const raw of [
      '---toml\nfoo = "bar"\n---\nSee [gone](gone.md).\n',
      "--- \ntype: Reference\n---\n\nSee [gone](gone.md).\n",
    ]) {
      const file = { path: "x.md", raw };
      expect(() => check([file], V3)).not.toThrow();
      const report = check([file], V3);
      expect(report.findings.filter((finding) => finding.rule === "double-frontmatter")).toEqual([]);
      expect(report.findings.some((finding) => finding.rule === "broken-link")).toBe(true);
    }
  });

  test("a date-time as-of keeps 0.2 results by day", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: 2026-08-05");
    expect(staleFiles(check([file], V2, { asOf: "2026-08-05T23:30:00Z" }))).toEqual([
      {
        severity: "warning",
        rule: "stale-after",
        file: "reference/a.md",
        message: "content is stale: stale_after 2026-08-05 has elapsed as of 2026-08-05",
      },
    ]);
    expect(staleFiles(check([file], V2, { asOf: "2026-08-04T23:30:00Z" }))).toEqual([]);
  });
});

describe("OCTX-954 E1 — rulings and corrections", () => {
  test("sub-index frontmatter is an error; root index frontmatter is allowed", () => {
    const sub = { path: "adr/index.md", raw: "---\ntype: Reference\n---\n# adr\n" };
    const root = { path: "index.md", raw: '---\nokf_version: "0.3"\n---\n# Docs\n' };
    expect(check([sub], V3).findings).toContainEqual({
      severity: "error",
      rule: "index-format",
      file: "adr/index.md",
      message: "adr/index.md must not have frontmatter",
    });
    expect(check([root], V3).findings.filter((finding) => finding.rule === "index-format")).toEqual([]);
  });

  test("a computation field and a fence warn, and multiple fences say the first is used", () => {
    const both = doc(
      "attested-computation/a.md",
      "type: Attested Computation\nruntime: bigquery\ncomputation: ./q.sql",
      "# Computation\n\n```sql\nselect 1\n```\n",
    );
    const bothReport = check([both], V3, { availablePaths: new Set([both.path, "attested-computation/q.sql"]) });
    expect(
      bothReport.findings.some((finding) => finding.message.includes("both a computation field and a fenced block")),
    ).toBe(true);

    const two = doc(
      "attested-computation/a.md",
      "type: Attested Computation\nruntime: bigquery",
      "## Computation\n\n```sql\nselect 1\n```\n\n```sql\nselect 2\n```\n",
    );
    expect(check([two], V3).findings).toContainEqual({
      severity: "warning",
      rule: "broken-computation",
      file: "attested-computation/a.md",
      message: 'Attested Computation has 2 fenced blocks under "Computation"; only the first is used',
    });

    const setext = doc(
      "attested-computation/a.md",
      "type: Attested Computation\nruntime: bigquery",
      "Computation\n-----------\n\n```sql\nselect 1\n```\n",
    );
    expect(
      check([setext], V3).findings.some((finding) =>
        finding.message.includes("no computation field and no fenced block"),
      ),
    ).toBe(true);
  });

  test("a broken body link is a warning in 0.3 and an error in 0.2; /x.md is ordinary only in 0.3", () => {
    const broken = { path: "adr/a.md", raw: "---\ntype: Reference\n---\nSee [gone](gone.md).\n" };
    const report3 = check([broken], V3);
    expect(report3.findings).toContainEqual({
      severity: "warning",
      rule: "broken-link",
      file: "adr/a.md",
      message: 'link "gone.md" on line 4 points at "adr/gone.md", which is not in the bundle',
    });
    expect(report3.errorCount).toBe(0);
    expect(check([broken], V2).errorCount).toBe(1);

    const absolute = { path: "adr/a.md", raw: "---\ntype: Reference\n---\nSee [x](/x.md).\n" };
    const target = { path: "x.md", raw: "---\ntype: Reference\n---\n# X\n" };
    expect(check([absolute, target], V3).findings).toEqual([]);
    const report2 = check([absolute, target], V2);
    expect(report2.findings.some((finding) => finding.rule === "portability")).toBe(true);
  });

  test("an unreadable stale_after is not reported by check", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: not-a-date");
    expect(hasDateSensitiveCheckRules([file], V3)).toBe(false);
    expect(staleFiles(check([file], V3, { asOf: "2026-12-22" }))).toEqual([]);
  });

  test("a sources resource with whitespace warns to encode a real file name", () => {
    const file = doc("a.md", "type: Reference\nsources:\n  - resource: my page.md");
    const withFile = check([file], V3, { availablePaths: new Set(["a.md", "my page.md"]) });
    expect(withFile.findings).toEqual([
      {
        severity: "warning",
        rule: "broken-source",
        file: "a.md",
        message: 'sources[0].resource "my page.md" names a file in the bundle; encode the space as %20',
      },
    ]);
    expect(check([file], V3, { availablePaths: new Set(["a.md"]) }).findings).toEqual([]);
  });

  test("two dangling path fields each get a finding", () => {
    const file = doc("adr/a.md", "type: Reference\nresource: /adr/gone.md\nsources:\n  - resource: /adr/gone.md");
    const findings = check([file], V3).findings.filter(
      (finding) => finding.rule === "broken-path" || finding.rule === "broken-source",
    );
    expect(findings).toHaveLength(2);
  });

  test("body links in angle brackets, with a title, %2Emd and b.MD#part", () => {
    const file = {
      path: "adr/a.md",
      raw: '---\ntype: Reference\n---\n[angle](<b.md>) [title](b.md "B") [encoded](b%2Emd) [upper](b.MD#part)\n',
    };
    const target = { path: "adr/b.md", raw: "---\ntype: Reference\n---\n# B\n" };
    const report = check([file, target], V3);
    const broken = report.findings.filter((finding) => finding.rule === "broken-link");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.severity).toBe("warning");
    expect(broken[0]?.message).toContain('"adr/b.MD"');
    expect(report.findings.some((finding) => finding.rule === "broken-anchor")).toBe(false);
    expect(report.findings.some((finding) => finding.rule === "portability")).toBe(true);
  });

  test("footnote text is not a link", () => {
    const file = {
      path: "adr/a.md",
      raw: "---\ntype: Reference\n---\nText[^s].\n\n[^s]: b.md\n",
    };
    expect(check([file], V3).findings).toEqual([]);
  });

  test("path resolution uses the checked bundle root name", () => {
    const file = doc("adr/a.md", "type: Reference\nresource: ../../guides/adr/missing.md");
    expect(okfPathTarget("../../guides/adr/missing.md", "adr", "guides")).toBe("adr/missing.md");
    expect(okfPathTarget("../../guides/adr/missing.md", "adr")).toBeNull();
    const withRoot = check([file], V3, { availablePaths: new Set(["adr/a.md"]), rootName: "guides" });
    expect(withRoot.findings.some((finding) => finding.rule === "broken-path")).toBe(true);
    expect(check([file], V3, { availablePaths: new Set(["adr/a.md"]) }).findings).toEqual([]);
  });

  test("paths are matched case-sensitively", () => {
    const file = doc("adr/a.md", "type: Reference\nresource: /adr/B.md");
    const report = check([file], V3, { availablePaths: new Set(["adr/a.md", "adr/b.md"]) });
    expect(report.findings).toContainEqual({
      severity: "warning",
      rule: "broken-path",
      file: "adr/a.md",
      message: 'resource "/adr/B.md" points at "adr/B.md", which is not in the bundle',
    });
  });

  test("a log sync leaves alone has no fault by itself", () => {
    const file = {
      path: "log.md",
      raw: [
        "# Change log",
        "",
        "Hand-written prose.",
        "",
        "## 2026-06-22",
        "",
        "- 2026-06-22T10:00:00Z def `docs/adr` New",
        "",
        "## 2026-06-20",
        "",
        "- 2026-06-20T10:00:00Z abc `docs/adr` Old",
        "",
      ].join("\n"),
    };
    expect(check([file], V3).findings).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a root index link out of the bundle is refused for 0.3", () => {
    const outside = fixture({
      "outside.md": '---\nokf_version: "0.3"\n---\nSECRET CONTENT\n',
    });
    const root = makeRoot();
    symlinkSync(join(outside, "outside.md"), join(root, "index.md"), "file");
    expect(() => loadBundleState(root)).toThrow(LoreError);
    try {
      loadBundleState(root);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("index.md");
      expect(message).toContain(join(outside, "outside.md"));
      expect(message).toContain("OKF 0.3 doesn't follow links out of the bundle");
      expect(message).toContain("put a real index.md there");
      expect(message).not.toContain("SECRET CONTENT");
      expect(message).not.toContain("okf_version");
    }
  });

  test.skipIf(process.platform === "win32")("a root index link out of the bundle stays for 0.2", () => {
    const outside = fixture({
      "outside.md": '---\nokf_version: "0.2"\n---\n',
    });
    const root = makeRoot();
    symlinkSync(join(outside, "outside.md"), join(root, "index.md"), "file");
    expect(loadBundleState(root)).toEqual({ okfVersion: "0.2", source: "declared" });
  });

  test.skipIf(process.platform === "win32")("a root index link inside the bundle works with 0.3", () => {
    const root = fixture({
      "meta/index.md": '---\nokf_version: "0.3"\n---\n',
    });
    symlinkSync("meta/index.md", join(root, "index.md"), "file");
    expect(loadBundleState(root)).toEqual({ okfVersion: "0.3", source: "declared" });
    const graph = loadBundle(root, { state: V3, profile: PROFILE3 });
    expect(graph.state).toEqual(V3);
  });

  test.skipIf(process.platform === "win32")("a bundle root reached through a link works", () => {
    const parent = makeRoot();
    const realRoot = join(parent, "real");
    mkdirSync(realRoot);
    writeFileSync(join(realRoot, "index.md"), '---\nokf_version: "0.3"\n---\n');
    const alias = join(parent, "alias");
    symlinkSync(realRoot, alias, "dir");
    expect(loadBundleState(alias)).toEqual({ okfVersion: "0.3", source: "declared" });
    expect(loadBundle(alias, { state: V3, profile: PROFILE3 }).state).toEqual(V3);
  });

  test.skipIf(process.platform === "win32")("a broken root index link stays missing", () => {
    const root = makeRoot();
    symlinkSync(join(root, "does-not-exist.md"), join(root, "index.md"), "file");
    expect(loadBundleState(root)).toEqual({ okfVersion: "0.1", source: "legacy-missing" });
  });

  test("0.2 behavior is unchanged for a date-only stale_after and date-time parse", () => {
    const file = doc("reference/a.md", "type: Reference\nstale_after: 2026-08-05");
    expect(check([file], V2, { asOf: "2026-08-05" }).findings).toHaveLength(1);
    expect(hasDateSensitiveCheckRules([file], V2)).toBe(true);
    expect(okfPathTarget("../../docs/adr/b.md", "adr")).toBe("adr/b.md");
  });
});

function runCheckFake(root: string, args: string[] = [], extra: Partial<CheckOptions> = {}) {
  let stdout = "";
  let stderr = "";
  const result = runCheck({
    root,
    output: { mode: "plain", color: false },
    args,
    stdout: {
      write: (chunk: string): void => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk: string): void => {
        stderr += chunk;
      },
    },
    headCommitDate: () => "2026-12-22",
    resolveHost: async () => ["93.184.216.34"],
    ...extra,
  });
  return { result, stdout: () => stdout, stderr: () => stderr };
}

describe("OCTX-954 E1 — review repairs", () => {
  test("1: a dot-path is outside the 0.3 bundle: no log, link or fence rule runs on it", () => {
    const dotLog = {
      path: ".templates/log.md",
      raw: "# Change log\n\n## YYYY-MM-DD\n\nSee [gone](gone.md).\n",
    };
    const dotFence = {
      path: ".templates/page.md",
      raw: "---\ntype: Reference\n---\n---\nNote: draft\n---\nBody.\n",
    };
    for (const file of [dotLog, dotFence]) {
      const report = check([file], V3);
      expect(report.findings).toEqual([]);
      expect(report.errorCount).toBe(0);
    }
  });

  test("2: Lore's own rules are warnings in 0.3 and gate only under --strict", () => {
    const secondFence = {
      path: "page.md",
      raw: "---\ntype: Reference\n---\n---\nNote: draft\n---\nBody.\n",
    };
    const blankFirst = {
      path: "blank.md",
      raw: "\n---\ntype: Reference\n---\nBody.\n",
    };
    const report = check([secondFence, blankFirst], V3);
    const double = report.findings.filter((finding) => finding.rule === "double-frontmatter");
    expect(double).toHaveLength(2);
    expect(double.every((finding) => finding.severity === "warning")).toBe(true);
    expect(double.find((finding) => finding.file === "blank.md")?.message).toContain(
      "the frontmatter must start on the first line",
    );
    expect(report.errorCount).toBe(0);

    const adrs = [doc("adr/0001-a.md", "type: Reference"), doc("adr/0001-b.md", "type: Reference")];
    const duplicate = check(adrs, V3).findings.filter((finding) => finding.rule === "duplicate-adr-ordinal");
    expect(duplicate).toHaveLength(1);
    expect(duplicate[0]?.severity).toBe("warning");
    expect(check(adrs, V3).errorCount).toBe(0);

    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\n---\n# Docs\n',
      "docs/page.md": secondFence.raw,
      "docs/blank.md": blankFirst.raw,
      "docs/adr/0001-a.md": doc("adr/0001-a.md", "type: Reference").raw,
      "docs/adr/0001-b.md": doc("adr/0001-b.md", "type: Reference").raw,
    });
    expect(runCheckFake(root).result).toBe(EXIT_OK);
    expect(runCheckFake(root, ["--strict"]).result).toBe(EXIT_CODES.validation);
  });

  test("3: a link or path field naming an existing bundle directory is not broken", () => {
    const page: CheckInputFile = {
      path: "adr/a.md",
      raw: [
        "---",
        "type: Reference",
        "summary: A.",
        "resource: ../subdir/",
        "sources:",
        "  - resource: ../subdir",
        "---",
        "[Sub](../subdir/) [Sub2](../subdir) [Root](/subdir/)",
        "",
      ].join("\n"),
    };
    const inner = doc("subdir/page.md", "type: Reference");
    for (const report of [
      check([page, inner], V3),
      check([page], V3, { availablePaths: new Set([page.path, "subdir/"]) }),
    ]) {
      expect(
        report.findings.filter(
          (finding) =>
            finding.rule === "broken-link" || finding.rule === "broken-path" || finding.rule === "broken-source",
        ),
      ).toEqual([]);
    }

    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\n---\n# Docs\n',
      "docs/adr/a.md": page.raw,
    });
    mkdirSync(join(root, "docs", "subdir"), { recursive: true });
    const run = runCheckFake(root);
    expect(run.result).toBe(EXIT_OK);
    expect(run.stdout()).not.toContain("[broken-link]");
    expect(run.stdout()).not.toContain("[broken-path]");
    expect(run.stdout()).not.toContain("[broken-source]");
  });

  test.skipIf(process.platform === "win32")(
    "4: check refuses a symlinked root index that leaves a 0.3 bundle, through the command",
    () => {
      const outside = fixture({
        "outside.md": '---\nokf_version: "0.3"\n---\nSECRET CONTENT\n',
      });
      const root = makeRoot();
      mkdirSync(join(root, "docs"), { recursive: true });
      symlinkSync(join(outside, "outside.md"), join(root, "docs", "index.md"), "file");
      writeFileSync(join(root, "docs", "page.md"), "---\ntype: Reference\n---\n# Page\n");
      let caught: unknown;
      try {
        runCheckFake(root);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LoreError);
      const message = (caught as Error).message;
      expect(message).toContain("index.md");
      expect(message).toContain(join(outside, "outside.md"));
      expect(message).toContain("OKF 0.3 doesn't follow links out of the bundle");
      expect(message).toContain("put a real index.md there");
      expect(message).not.toContain("SECRET CONTENT");
    },
  );

  test.skipIf(process.platform === "win32")(
    "4: check reads an in-bundle symlinked root index as 0.3, not as 0.1",
    () => {
      const root = fixture({
        "docs/meta/real.md": '---\nokf_version: "0.3"\n---\n# Root\n',
        "docs/adr/a.md": "---\ntype: Reference\n---\nSee [gone](gone.md).\n",
      });
      symlinkSync("meta/real.md", join(root, "docs", "index.md"), "file");
      const run = runCheckFake(root);
      expect(run.result).toBe(EXIT_OK);
      expect(run.stdout()).toContain("[broken-link]");
    },
  );

  test("5: broken-link warnings name page, line and target, and the summary counts them", () => {
    const file = {
      path: "adr/a.md",
      raw: "---\ntype: Reference\n---\n\nSee [gone](gone.md).\n",
    };
    const broken = check([file], V3).findings.filter((finding) => finding.rule === "broken-link");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.severity).toBe("warning");
    expect(broken[0]?.file).toBe("adr/a.md");
    expect(broken[0]?.message).toContain('"gone.md"');
    expect(broken[0]?.message).toContain("line 5");

    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\n---\n# Docs\n',
      "docs/adr/a.md": file.raw,
    });
    const run = runCheckFake(root);
    expect(run.result).toBe(EXIT_OK);
    expect(run.stdout()).toContain("1 broken link");
    expect(run.stdout()).toContain("adr/a.md [broken-link]");
  });

  test("6: ../other/docs resolves links as docs does when run inside that folder", () => {
    const pageRaw = "---\ntype: Reference\nsummary: A.\n---\nSee [gone](gone.md).\n";
    const files = [{ path: "adr/a.md", raw: pageRaw }];
    const inside = check(files, V3, { rootName: "docs" }).findings.filter((finding) => finding.rule === "broken-link");
    const outside = check(files, V3, { rootName: "../other/docs" }).findings.filter(
      (finding) => finding.rule === "broken-link",
    );
    expect(outside).toEqual(inside);
    expect(outside).toHaveLength(1);

    const parent = makeRoot();
    const other = join(parent, "other");
    const work = join(parent, "work");
    mkdirSync(join(other, "docs", "adr"), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(other, "docs", "index.md"), '---\nokf_version: "0.3"\n---\n# Docs\n');
    writeFileSync(join(other, "docs", "adr", "a.md"), pageRaw);
    const fromInside = runCheckFake(other, ["docs"]);
    const fromOutside = runCheckFake(work, ["../other/docs"]);
    expect(fromInside.result).toBe(EXIT_OK);
    expect(fromOutside.result).toBe(EXIT_OK);
    expect(fromOutside.stdout()).toBe(fromInside.stdout());
    expect(fromOutside.stdout()).toContain("[broken-link]");
  });

  test("7: padded and ---toml first lines are reported for their page, and other pages are still checked", async () => {
    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\n---\n# Docs\n',
      "docs/padded.md": "--- \ntype: Reference\n---\n\nSee [gone](gone.md).\n",
      "docs/toml.md": '---toml\nfoo = "bar"\n---\nSee [gone](gone.md).\n',
      "docs/other.md": "---\ntype: Reference\n---\nSee [also](also.md).\n",
    });
    const sync = runCheckFake(root);
    expect(sync.result).toBe(EXIT_OK);
    expect(sync.stdout()).toContain("padded.md [broken-link]");
    expect(sync.stdout()).toContain("toml.md [broken-link]");
    expect(sync.stdout()).toContain("other.md [broken-link]");

    const external = runCheckFake(root, ["--external"], {
      fetch: async () => ({ ok: true, status: 200 }),
    });
    expect(await external.result).toBe(EXIT_OK);
    expect(external.stdout()).toContain("padded.md [broken-link]");
    expect(external.stdout()).toContain("toml.md [broken-link]");
    expect(external.stdout()).toContain("other.md [broken-link]");
  });

  test("8: empty or non-mapping frontmatter in log.md or a sub-index is an error in 0.3", () => {
    for (const raw of ["---\n---\n# Change log\n", "---\n- item\n---\n# Change log\n"]) {
      expect(check([{ path: "log.md", raw }], V3).findings).toContainEqual({
        severity: "error",
        rule: "log-format",
        file: "log.md",
        message: "log.md must not have frontmatter",
      });
    }
    for (const raw of ["---\n---\n# Sub\n", "---\n- item\n---\n# Sub\n"]) {
      expect(check([{ path: "adr/index.md", raw }], V3).findings).toContainEqual({
        severity: "error",
        rule: "index-format",
        file: "adr/index.md",
        message: "adr/index.md must not have frontmatter",
      });
    }
  });

  test("9: a heading inside a quote or a list is text, not a log heading", () => {
    const raw = [
      "# Change log",
      "",
      "> ## Note",
      "",
      "- ## List note",
      "",
      "## 2026-06-22",
      "",
      "- 2026-06-22T10:00:00Z abc `docs/adr` New",
      "",
    ].join("\n");
    expect(check([{ path: "log.md", raw }], V3).findings).toEqual([]);
  });

  test("note: --as-of accepts a date-time with a zone", () => {
    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\n---\n# Docs\n',
      "docs/a.md": "---\ntype: Reference\nsummary: A.\n---\nBody.\n",
    });
    const run = runCheckFake(root, ["--as-of", "2026-12-30T13:00:00+01:00"]);
    expect(run.result).toBe(EXIT_OK);
    expect(run.stdout()).not.toContain("--as-of must be");
  });

  test("note: Computation section names ignore case and a nested heading counts a fence once", () => {
    const lower = doc(
      "attested-computation/lower.md",
      "type: Attested Computation\nruntime: bigquery",
      "## computation\n\n```sql\nselect 1\n```\n",
    );
    const nested = doc(
      "attested-computation/nested.md",
      "type: Attested Computation\nruntime: bigquery",
      "# Computation\n\n## Computation\n\n```sql\nselect 1\n```\n",
    );
    for (const file of [lower, nested]) {
      expect(check([file], V3).findings.filter((finding) => finding.rule === "broken-computation")).toEqual([]);
    }
  });

  test("note: a link inside a footnote's text is a link", () => {
    const file = {
      path: "adr/a.md",
      raw: "---\ntype: Reference\n---\nFootnote[^s].\n\n[^s]: [b](b.md)\n",
    };
    const broken = check([file], V3).findings.filter((finding) => finding.rule === "broken-link");
    expect(broken).toHaveLength(1);
    expect(broken[0]?.severity).toBe("warning");
    expect(broken[0]?.message).toContain('link "b.md"');
    expect(broken[0]?.message).toContain("line 6");
  });
});

const ROOT_03 = '---\nokf_version: "0.3"\n---\n# Docs\n';
const ROOT_02 = '---\nokf_version: "0.2"\ntype: Reference\ntitle: Docs\nsummary: Root.\n---\n# Docs\n';

function page03(extra = "type: Reference", body = "Body.\n"): string {
  return `---\n${extra}\ntitle: Page\ndescription: A page.\n---\n${body}`;
}

/** Run `check` on a fresh root holding `files`, plain and strict. */
function runOn(files: Record<string, string>, args: string[] = []) {
  const root = fixture(files);
  return { root, run: runCheckFake(root, args), strict: runCheckFake(root, [...args, "--strict"]) };
}

describe("OCTX-954 E1 — second repairs", () => {
  test("a blank first line is no frontmatter fault when no frontmatter block follows", () => {
    const { run, strict } = runOn({
      "docs/index.md": ROOT_03,
      "docs/adr/index.md": "\n# ADRs\n",
      "docs/log.md": "\n# Change log\n\n## 2026-06-22\n",
      "docs/list.md": "\n---\n- item\n---\n",
    });
    expect(run.stdout()).not.toContain("[double-frontmatter]");
    expect(run.result).toBe(EXIT_OK);
    expect(strict.result).toBe(EXIT_OK);
  });

  test("a frontmatter block after blank lines is reported", () => {
    const { run, strict } = runOn({ "docs/index.md": ROOT_03, "docs/blank.md": `\n${page03()}` });
    expect(run.stdout()).toContain("blank.md [double-frontmatter]: the frontmatter must start on the first line");
    expect(run.result).toBe(EXIT_OK);
    expect(strict.result).toBe(EXIT_CODES.validation);
  });

  test("a link to an existing folder gives no finding, with --strict too", () => {
    const { root } = runOn({
      "docs/index.md": ROOT_03,
      "docs/a.md": page03("type: Reference", "[Sub](subdir/) [Sub2](subdir) [Root](/subdir/) [Here](.)\n"),
    });
    mkdirSync(join(root, "docs", "subdir"));
    const strict = runCheckFake(root, ["--strict"]);
    expect(strict.stdout()).not.toContain("a.md [");
    expect(strict.result).toBe(EXIT_OK);
  });

  test("a page whose frontmatter is no mapping is an error", () => {
    for (const block of ["- item", "just text"]) {
      const { run } = runOn({ "docs/index.md": ROOT_03, "docs/page.md": `---\n${block}\n---\n# Page\n` });
      expect(run.stdout()).toContain("error page.md [frontmatter]: frontmatter in docs/page.md must be a YAML mapping");
      expect(run.result).toBe(EXIT_CODES.validation);
    }
  });

  test("a folder that declares 0.3 is judged by 0.3 beside 0.2 docs", () => {
    const typeless = "---\ntitle: Draft\n---\nBody.\n";
    const files = {
      "docs/index.md": ROOT_02,
      "bundles/acme/index.md": ROOT_03,
      "bundles/acme/page.md": typeless,
    };
    expect(runOn(files, ["bundles/acme"]).run.result).toBe(EXIT_OK);
    // Without a declaration of its own, and with 0.2 of its own, the docs root's rule holds.
    const undeclared = runOn({ "docs/index.md": ROOT_02, "bundles/acme/page.md": typeless }, ["bundles/acme"]);
    expect(undeclared.run.result).toBe(EXIT_CODES.validation);
    const declared02 = runOn({ ...files, "bundles/acme/index.md": ROOT_02 }, ["bundles/acme"]);
    expect(declared02.run.result).toBe(EXIT_CODES.validation);
  });

  test("an ADR without a Status section, status archived and title yes are warnings on 0.3", () => {
    for (const [name, raw] of [
      ["adr/0001-a.md", page03("type: ADR")],
      ["old.md", page03("type: Reference\nstatus: archived")],
      ["yes.md", "---\ntype: Reference\ntitle: yes\ndescription: A page.\n---\nBody.\n"],
    ] as const) {
      const { run } = runOn({ "docs/index.md": ROOT_03, [`docs/${name}`]: raw });
      expect(run.stdout()).not.toContain(`error ${name}`);
      expect(run.result).toBe(EXIT_OK);
    }
    const { run } = runOn({
      "docs/index.md": ROOT_03,
      "docs/yes.md": "---\ntype: Reference\ntitle: yes\ndescription: A page.\n---\nBody.\n",
    });
    expect(run.stdout()).toContain("warning yes.md [");
  });
});

/** Run `check --json` and return its report and exit code. */
async function report(root: string, args: string[] = [], extra: Partial<CheckOptions> = {}) {
  const run = runCheckFake(root, args, { output: { mode: "json", color: false }, ...extra });
  const code = await run.result;
  return { code, data: JSON.parse(run.stdout()).data as CheckReport };
}

/** A tracker that knows no task: a run that reaches it for one fails. */
const NO_TRACKER = {} as NonNullable<CheckOptions["adapter"]>;

const BAD_YAML = "---\ntype: Reference\ntitle: [open\n---\nBody.\n";

/** One fault of each kind, in one folder. */
function faultyFolder(dir: string): Record<string, string> {
  return {
    [`${dir}/index.md`]: "---\ntitle: Sub\n---\n# Sub\n",
    [`${dir}/log.md`]: "# Change log\n\n## not a date\n",
    [`${dir}/links.md`]: page03(
      "type: Reference",
      "[root](/target.md) [gone](/gone.md) [anchor](/target.md#none) [out](../../../../x.md) [[wiki]]\n",
    ),
    [`${dir}/paths.md`]: page03(
      "type: Reference\nresource: /gone.md\nsuperseded_by: /target.md\nsources:\n  - resource: /gone.sql",
    ),
    [`${dir}/stale.md`]: page03("type: Reference\nstale_after: 2026-01-01T00:00:00Z"),
    [`${dir}/computation.md`]: page03("type: Attested Computation\nruntime: bigquery"),
    [`${dir}/relation.md`]: page03("type: Reference\nrelations:\n  - kind: requires\n    target: gone"),
    [`${dir}/unknown.md`]: page03("type: Metric"),
    [`${dir}/fence.md`]: page03("type: Reference", "---\ntype: Reference\n---\nBody.\n"),
    [`${dir}/yaml.md`]: BAD_YAML,
    [`${dir}/list.md`]: "---\n- item\n---\nBody.\n",
    [`${dir}/README.md`]: "# Read me\n",
    [`${dir}/_part.md`]: page03(),
    [`${dir}/constitution.md`]: page03("type: Constitution"),
  };
}

describe("OCTX-954 E1 — a folder is judged as part of its bundle", () => {
  const files = {
    "docs/index.md": ROOT_03,
    "docs/target.md": page03(),
    "docs/constitution.md": page03("type: Constitution"),
    ...faultyFolder("docs/area"),
    ...faultyFolder("docs/area/deep"),
    ...faultyFolder("docs/other"),
  };

  test("check <folder> gives exactly the whole run's findings about that folder, at depth 1 and 2", async () => {
    const root = fixture(files);
    const whole = await report(root);
    const kinds = new Set(whole.data.findings.map((finding) => finding.rule));
    for (const rule of [
      "broken-link",
      "broken-anchor",
      "broken-path",
      "broken-source",
      "broken-computation",
      "supersession",
      "stale-after",
      "log-format",
      "index-format",
      "unknown-type",
      "double-frontmatter",
      "frontmatter",
      "not-a-concept",
      "portability",
      "required-section",
      "singleton-type",
      "broken-relation",
    ]) {
      expect([...kinds]).toContain(rule as never);
    }
    for (const folder of ["area", "area/deep"]) {
      const part = await report(root, [`docs/${folder}`]);
      const expected = whole.data.findings.filter((finding) => finding.file.startsWith(`${folder}/`));
      expect(expected.length).toBeGreaterThan(15);
      expect(part.data.findings).toEqual(expected);
      expect(part.code).toBe(EXIT_CODES.validation);
    }
  });

  test("a link from the bundle's root is good, and a bad log heading is an error, in a folder run", () => {
    const linked = runOn(
      {
        "docs/index.md": ROOT_03,
        "docs/reference/x.md": page03(),
        "docs/adr/a.md": page03("type: Reference", "[x](/reference/x.md) [up](../reference/x.md)\n"),
      },
      ["docs/adr"],
    );
    expect(linked.strict.stdout()).toContain("1 file, 0 errors, 0 warnings, 0 broken links");
    expect(linked.strict.result).toBe(EXIT_OK);
    const log = runOn({ "docs/index.md": ROOT_03, "docs/adr/log.md": "# Log\n\n## docs/adr\n" }, ["docs/adr"]);
    expect(log.run.stdout()).toContain("error adr/log.md [log-format]");
    expect(log.run.result).toBe(EXIT_CODES.validation);
  });

  test("two folders, and a folder beside its bundle, are reported once each", async () => {
    const root = fixture(files);
    const whole = await report(root);
    expect((await report(root, ["docs/area", "docs"])).data).toEqual(whole.data);
    expect((await report(root, ["docs", "docs/area"])).data).toEqual(whole.data);
    const both = await report(root, ["docs/area", "docs/other"]);
    expect(both.data.findings).toEqual(whole.data.findings.filter((finding) => /^(?:area|other)\//.test(finding.file)));
  });

  test("the bundle can be the repository itself, or a folder outside docs", () => {
    const broken = page03("type: Reference", "[ok](/target.md) [gone](/gone.md)\n");
    for (const base of ["", "bundles/acme/"]) {
      const { run } = runOn(
        { [`${base}index.md`]: ROOT_03, [`${base}target.md`]: page03(), [`${base}sub/a.md`]: broken },
        [`${base}sub`],
      );
      expect(run.stdout()).toContain("warning sub/a.md [broken-link]");
      expect(run.stdout()).toContain("1 file, 0 errors, 1 warning, 1 broken link");
    }
  });

  test.skipIf(process.platform === "win32")("a folder reached through a link belongs where it is", () => {
    const root = fixture({
      "docs/index.md": ROOT_03,
      "docs/target.md": page03(),
      "docs/adr/a.md": page03("type: Reference", "[ok](/target.md)\n"),
    });
    symlinkSync(join(root, "docs", "adr"), join(root, "alias"), "dir");
    const strict = runCheckFake(root, ["alias", "--strict"]);
    expect(strict.stdout()).toContain("1 file, 0 errors, 0 warnings");
    expect(strict.result).toBe(EXIT_OK);
  });

  test("a folder with its own declaration stays a bundle of its own", () => {
    const page = page03("type: Reference", "[x](/x.md)\n");
    const { run } = runOn(
      { "docs/index.md": ROOT_03, "docs/x.md": page03(), "docs/own/index.md": ROOT_03, "docs/own/a.md": page },
      ["docs/own"],
    );
    expect(run.stdout()).toContain("warning a.md [broken-link]");
  });

  test("0.2 keeps its rule: a folder's links resolve inside that folder", () => {
    const { run } = runOn(
      {
        "docs/index.md": ROOT_02,
        "docs/x.md": page03("type: Reference\nsummary: X."),
        "docs/adr/a.md": page03("type: Reference\nsummary: A.", "[x](/x.md)\n"),
      },
      ["docs/adr"],
    );
    expect(run.stdout()).toContain("error a.md [broken-link]");
    expect(run.result).toBe(EXIT_CODES.validation);
  });
});

describe("OCTX-954 E1 — links to what exists", () => {
  const assets = {
    "docs/index.md": ROOT_03,
    "docs/LICENSE": "MIT\n",
    "docs/sql/revenue.sql": "select 1\n",
    "docs/sql/it's (v2).sql": "select 2\n",
    "docs/orders.v2": "data\n",
    "docs/b.md": page03(),
  };

  test("an asset or a folder gives no finding, with --strict too", () => {
    const body =
      "[a](../sql/revenue.sql) [b](/sql/revenue.sql) [c](/LICENSE) [d](../LICENSE#mit) [e](/orders.v2) " +
      "[f](/sql) [g](../sql/) [h](/) [i](..) [j](<../sql/it's%20(v2).sql>) [k](/sql/revenue.sql?raw=1)\n";
    const { strict } = runOn({ ...assets, "docs/adr/a.md": page03("type: Reference", body) });
    expect(strict.stdout()).not.toContain("a.md [");
    expect(strict.result).toBe(EXIT_OK);
  });

  test("a path outside the bundle is not taken for a page without .md", () => {
    const { strict } = runOn({ ...assets, "docs/a.md": page03("type: Reference", "[src](../src/) [l](../LICENSE)\n") });
    expect(strict.stdout()).not.toContain("a.md [");
    expect(strict.result).toBe(EXIT_OK);
  });

  test("a path that names nothing warns once, and suggests .md only when that page exists", () => {
    const { run, strict } = runOn({ ...assets, "docs/a.md": page03("type: Reference", "[no](gone) [no](gone.sql)\n") });
    expect(run.stdout().match(/warning a\.md \[/g)).toHaveLength(2);
    expect(run.stdout()).not.toContain("[portability]");
    expect(run.result).toBe(EXIT_OK);
    expect(strict.result).toBe(EXIT_CODES.validation);
    const suggested = runOn({ ...assets, "docs/a.md": page03("type: Reference", "[b](b)\n") }).run;
    expect(suggested.stdout()).toContain('[broken-link]: link "b"');
    expect(suggested.stdout()).toContain("is missing the .md suffix");
  });

  test("an asset path with a raw space still has to be encoded", () => {
    const { run } = runOn({ ...assets, "docs/a.md": page03("type: Reference", "[x](<sql/it's (v2).sql>)\n") });
    expect(run.stdout()).toContain("has an unencoded character");
  });

  test.skipIf(process.platform === "win32")("a symlink counts only when its target is inside the bundle", () => {
    const root = fixture({ ...assets, "x.sql": "", "docs/a.md": page03("type: Reference", "[in](in.sql)\n") });
    symlinkSync("sql/revenue.sql", join(root, "docs", "in.sql"));
    expect(runCheckFake(root).stdout()).toContain("0 broken links");
    rmSync(join(root, "docs", "in.sql"));
    symlinkSync("../x.sql", join(root, "docs", "in.sql"));
    expect(runCheckFake(root).stdout()).toContain("1 broken link");
  });
});

describe("OCTX-954 E1 — one page never ends the run", () => {
  test("a page without type is no concept: one warning, exit 0, with --strict too", () => {
    for (const raw of [
      "# Read me\n",
      "---\ntitle: X\ntasks: [a]\n---\nBody.\n",
      "---\ntype: ''\ntasks: nonsense\nstale_after: 2020-01-01\n---\nBody.\n",
      "---\ntype: 5\ntitle: yes\n---\nBody.\n",
      "---\n---\nBody.\n",
    ]) {
      const { run, strict } = runOn({ "docs/index.md": ROOT_03, "docs/README.md": raw }, []);
      expect(run.stdout()).toContain("warning README.md [not-a-concept]");
      expect(run.stdout()).toContain("2 files, 0 errors, 1 warning");
      expect(run.result).toBe(EXIT_OK);
      expect(strict.result).toBe(EXIT_OK);
    }
  });

  test("a page without type takes no ADR number and needs no commit date", () => {
    const root = fixture({
      "docs/index.md": ROOT_03,
      "docs/adr/0001-a.md": page03(),
      "docs/adr/0001-notes.md": "---\nstale_after: 2020-01-01\n---\nNotes.\n",
    });
    const run = runCheckFake(root, ["--strict"], { headCommitDate: () => null });
    expect(run.stdout()).not.toContain("[duplicate-adr-ordinal]");
    expect(run.result).toBe(EXIT_OK);
  });

  test("a page with bad YAML is a finding, and the other pages are still judged", async () => {
    const root = fixture({
      "docs/index.md": ROOT_03,
      "docs/bad.md": BAD_YAML,
      "docs/open.md": "---\ntype: Reference\n",
      "docs/z.md": page03("type: Reference", "[gone](gone.md)\n"),
    });
    const { code, data } = await report(root);
    expect(code).toBe(EXIT_CODES.validation);
    expect(data.complete).toBe(true);
    const errors = data.findings.filter((finding) => finding.severity === "error").map((finding) => finding.file);
    expect(errors).toContain("bad.md");
    expect(data.findings.some((finding) => finding.file === "z.md" && finding.rule === "broken-link")).toBe(true);
  });

  test("a root index with bad YAML that shows its version is a finding", async () => {
    const root = fixture({
      "docs/index.md": '---\nokf_version: "0.3"\ntitle: [open\n---\n# Docs\n',
      "docs/z.md": page03("type: Reference", "[gone](/gone.md)\n"),
    });
    for (const args of [[], ["docs"]]) {
      const { code, data } = await report(root, args);
      expect(code).toBe(EXIT_CODES.validation);
      expect(data.findings.map((finding) => `${finding.severity} ${finding.file} ${finding.rule}`)).toEqual([
        "warning z.md broken-link",
        "error index.md frontmatter",
      ]);
    }
  });

  test("an agent profile does not let one bad page end the run", async () => {
    const root = fixture({
      "docs/index.md": ROOT_03,
      "docs/bad.md": BAD_YAML,
      "docs/loose.md": page03("type: Reference\nstatus: archived"),
    });
    mkdirSync(join(root, ".lore", "agents"), { recursive: true });
    for (const pinned of ["loose", "bad"]) {
      writeFileSync(
        join(root, ".lore", "agents", "docs.toml"),
        `schema_version = 1\nname = "docs"\ndescription = "Docs."\nkind = "specialist"\npinned = ["${pinned}"]\n`,
      );
      const { code, data } = await report(root);
      expect(code).toBe(EXIT_CODES.validation);
      expect(data.findings.some((finding) => finding.file === "bad.md" && finding.severity === "error")).toBe(true);
    }
  });

  test("a page without its managed task block is a finding, and later pages are still reconciled", async () => {
    const linked = "type: Story\ntasks:\n  - lore-1\nlore_task_status: todo";
    const root = fixture({
      "docs/index.md": ROOT_03,
      "docs/stories/a.md": page03(linked, "No markers here.\n"),
      "docs/stories/b.md": page03(linked, "<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n"),
    });
    const adapter = fakeAdapter([makeTask("LORE-1", { status: "Done" })]);
    const { code, data } = await report(root, [], { adapter });
    expect(code).toBe(EXIT_CODES.validation);
    expect(data.complete).toBe(true);
    const found = data.findings.map((finding) => `${finding.severity} ${finding.file} ${finding.rule}`);
    expect(found).toContain("error stories/a.md managed-block-drift");
    expect(found).toContain("error stories/b.md status-drift");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable page is a finding", async () => {
    const root = fixture({ "docs/index.md": ROOT_03, "docs/shut.md": page03(), "docs/z.md": "# Z\n" });
    chmodSync(join(root, "docs", "shut.md"), 0o000);
    const { code, data } = await report(root);
    expect(code).toBe(EXIT_CODES.validation);
    expect(data.findings.map((finding) => `${finding.file} ${finding.rule}`)).toEqual([
      "shut.md frontmatter",
      "z.md not-a-concept",
    ]);
  });
});

describe("OCTX-954 E1 — a reserved file is never a concept", () => {
  test("a root index with concept keys is judged by its own rules only", () => {
    for (const keys of [
      "type: Reference\ntitle: yes",
      "type: Nonsense\nstatus: 7\ntasks: [a]",
      "type: Constitution\nstale_after: 2020-01-01\nresource: /gone.md",
    ]) {
      const { strict } = runOn({ "docs/index.md": `---\nokf_version: "0.3"\n${keys}\n---\n# Docs\n` });
      expect(strict.stdout()).toContain("1 file, 0 errors, 0 warnings");
      expect(strict.result).toBe(EXIT_OK);
    }
  });

  test("a sub-index or log with a type has the one fault of its frontmatter", async () => {
    const raw = "---\ntype: Nonsense\ntitle: yes\ntasks: [a]\n---\n# X\n";
    const root = fixture({ "docs/index.md": ROOT_03, "docs/adr/index.md": raw, "docs/adr/log.md": raw });
    const { code, data } = await report(root, [], { adapter: NO_TRACKER });
    expect(data.findings.map((finding) => `${finding.file} ${finding.rule}`)).toEqual([
      "adr/index.md index-format",
      "adr/log.md log-format",
    ]);
    expect(code).toBe(EXIT_CODES.validation);
  });

  test("an unclosed fence in a sub-index or log is an error", () => {
    for (const [path, raw] of [
      ["adr/index.md", "---\ntitle: Sub\n"],
      ["log.md", "---\ntitle: Log\n"],
    ] as const) {
      expect(check([{ path, raw }], V3).findings).toContainEqual({
        severity: "error",
        rule: "frontmatter",
        file: path,
        message: expect.stringContaining("has no closing --- line"),
      });
    }
  });

  test("a YAML indicator warns on a 0.3 page in check", () => {
    const raw = "---\ntype: Reference\ntitle: &lead alice\ndescription: A page.\n---\nBody.\n";
    const { run, strict } = runOn({ "docs/index.md": ROOT_03, "docs/page.md": raw });
    expect(run.stdout()).toContain("warning page.md [quote-safety]");
    expect(run.result).toBe(EXIT_OK);
    expect(strict.result).toBe(EXIT_CODES.validation);
  });
});

describe("OCTX-954 E1 — conformance (OKF 0.3 section 11.1)", () => {
  test("the example bundle of the appendix passes", async () => {
    const { code, data } = await report(join(import.meta.dir, "fixtures"), ["okf-03-appendix-a"]);
    expect(data.fileCount).toBe(6);
    expect(data.findings.filter((finding) => finding.severity === "error")).toEqual([]);
    expect(data.findings.filter((finding) => finding.rule.startsWith("broken-"))).toEqual([]);
    expect(code).toBe(EXIT_OK);
  });

  for (const [name, file, raw] of [
    ["a page whose frontmatter is no valid YAML", "docs/page.md", BAD_YAML],
    ["a page whose frontmatter is no mapping", "docs/page.md", "---\n- item\n---\nBody.\n"],
    ["a root index that is no valid YAML", "docs/index.md", '---\nokf_version: "0.3"\ntitle: [open\n---\n'],
    ["a sub-index with frontmatter", "docs/adr/index.md", "---\ntitle: Sub\n---\n# Sub\n"],
    ["a log with frontmatter", "docs/log.md", "---\ntitle: Log\n---\n# Log\n"],
    ["a log heading that is no date", "docs/log.md", "# Log\n\n## Yesterday\n"],
  ] as const) {
    test(`${name} fails with exit 6`, async () => {
      const { code, data } = await report(fixture({ "docs/index.md": ROOT_03, "docs/ok.md": page03(), [file]: raw }));
      expect(data.findings.filter((finding) => finding.severity === "error").map((finding) => finding.file)).toEqual([
        file.slice("docs/".length),
      ]);
      expect(code).toBe(EXIT_CODES.validation);
    });
  }
});
