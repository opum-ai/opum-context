/** A zod upgrade changes nothing: compare with the answers the published 1.0.1 gave (OCTX-998). */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { runCheck } from "../src/commands/check";
import { runSchema } from "../src/commands/schema";
import { runTypes } from "../src/commands/types";
import { runValidate } from "../src/commands/validate";
import { toDraft7 } from "../src/core/zod-compat";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const FROZEN = join(import.meta.dir, "fixtures", "frozen-1.0.1");
const JSON_CTX: OutputContext = { mode: "json", color: false };
const PROJECTS = ["default", "custom"].flatMap((kind) => ["0.1", "0.2", "0.3"].map((okf) => ({ kind, okf })));
const SCHEMAS = join(".opum", "context", "schemas");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-zod-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, contents: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}

function project(okf: string, profile?: string): void {
  put("docs/index.md", `---\ntype: Reference\nokf_version: "${okf}"\nsummary: The docs index.\n---\n# Docs\n`);
  if (profile !== undefined) put(".opum/context/profile.toml", profile);
}

function frozenProject(kind: string, okf: string): string {
  const frozen = join(FROZEN, `${kind}-${okf}`);
  project(okf, kind === "custom" ? readFileSync(join(frozen, "profile.toml"), "utf8") : undefined);
  return frozen;
}

describe.each(PROJECTS)("$kind profile, OKF $okf", ({ kind, okf }) => {
  test("schema export writes the frozen files, and no other", () => {
    const frozen = frozenProject(kind, okf);
    expect(runSchema({ root, output: JSON_CTX, stdout: capture(), args: ["export"] })).toBe(0);
    const names = readdirSync(join(frozen, "schemas")).sort();
    expect(names.length).toBeGreaterThan(0);
    expect(readdirSync(join(root, SCHEMAS)).sort()).toEqual(names);
    for (const name of names) {
      expect(readFileSync(join(root, SCHEMAS, name), "utf8")).toBe(readFileSync(join(frozen, "schemas", name), "utf8"));
    }
  });

  test("types --json answers as frozen", () => {
    const frozen = frozenProject(kind, okf);
    const stdout = capture();
    expect(runTypes({ root, output: JSON_CTX, stdout, args: [] })).toBe(0);
    expect(stdout.text()).toBe(readFileSync(join(frozen, "types.json"), "utf8"));
  });

  test("check reports no schema-drift on the committed frozen files", async () => {
    const frozen = frozenProject(kind, okf);
    for (const name of readdirSync(join(frozen, "schemas"))) {
      put(join(SCHEMAS, name), readFileSync(join(frozen, "schemas", name), "utf8"));
    }
    const stdout = capture();
    await runCheck({ root, output: JSON_CTX, stdout, stderr: capture(), args: [] });
    expect(existsSync(join(root, SCHEMAS))).toBe(true);
    expect(JSON.parse(stdout.text()).kind).toBe("check.report");
    expect(stdout.text()).not.toContain("schema-drift");
  });
});

interface DateCase {
  okf: string;
  field: "timestamp" | "when" | "stale_after";
  yaml: string;
  accepted: boolean;
  severity: string | null;
}

const WHEN_PROFILE = (okf: string) => `[profile]
name = "dates"
okf_version = "${okf}"

[base.fields]
type = { required = true }

[[types]]
name = "Widget"
fields = { when = { kind = "datetime" } }
`;

test("all 384 date values are judged as frozen", () => {
  const cases = JSON.parse(readFileSync(join(FROZEN, "dates.json"), "utf8")) as DateCase[];
  let compared = 0;
  const different: string[] = [];
  for (const [index, item] of cases.entries()) {
    rmSync(join(root, ".opum"), { recursive: true, force: true });
    const widget = item.field === "when";
    project(item.okf, widget ? WHEN_PROFILE(item.okf) : undefined);
    const head = widget ? "type: Widget" : "type: Reference\nsummary: A date.";
    put(`docs/date-${index}.md`, `---\n${head}\n${item.field}: ${item.yaml}\n---\n# Date\n`);
    const stdout = capture();
    runValidate({ root, output: JSON_CTX, stdout, stderr: capture(), args: [`docs/date-${index}.md`] });
    const report = JSON.parse(stdout.text()).data as {
      files: { path: string; findings: { severity: string; message: string }[] }[];
    };
    const file = report.files.find((entry) => entry.path === `docs/date-${index}.md`);
    if (file === undefined) continue;
    // The frozen answers count only what is said about the value, not a missing title or summary.
    const found = file.findings
      .filter(({ message }) => message.includes(item.field) && /ISO|Invalid|malformed|must/.test(message))
      .map((finding) => finding.severity);
    const severity = found.includes("error") ? "error" : found.includes("warning") ? "warning" : null;
    compared += 1;
    if (severity !== item.severity || (severity === null) !== item.accepted) {
      different.push(`${item.okf} ${item.field} ${item.yaml}: ${severity}, frozen ${item.severity}`);
    }
  }
  expect(compared).toBeGreaterThanOrEqual(384);
  expect(different).toEqual([]);
});

test("only the shared helpers call zod's date-time and JSON Schema functions", () => {
  const src = join(import.meta.dir, "..", "src");
  const callers = [...new Bun.Glob("**/*.ts").scanSync(src)].filter((path) =>
    /z\s*\.\s*(toJSONSchema|iso\s*\.\s*datetime)\s*\(/.test(readFileSync(join(src, path), "utf8")),
  );
  expect(callers).toEqual([join("core", "zod-compat.ts")]);
});

test("the marker that keeps anyOf is removed, and a field of the same name stays", () => {
  const json = toDraft7(z.object({ "x-keep-any-of": z.string().nullish(), plain: z.string().nullish() }));
  const nullable = { anyOf: [{ type: "string" }, { type: "null" }] };
  expect(json.properties).toEqual({ "x-keep-any-of": nullable, plain: nullable });
  expect(Object.keys(json)).not.toContain("x-keep-any-of");
});
