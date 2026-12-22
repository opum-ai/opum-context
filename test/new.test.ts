import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { runInit } from "../src/commands/init";
import { type NewResult, runNew } from "../src/commands/new";
import { loadBundle } from "../src/core/bundle";
import { loadProfile } from "../src/core/profile";
import { validateConceptText } from "../src/core/validate";
import { LoreError, WarningCollector } from "../src/errors";
import { VERSION } from "../src/meta";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const FIXED_CLOCK = (): Date => new Date("2026-06-25T12:00:00Z");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-new-"));
  // `new` is run inside an initialized bundle: `init` creates `.opum/context/schemas/` (so a known
  // type gets its editor modeline) and `.opum/context/templates/` (where user-template tests drop files).
  runInit({ root, args: ["--allow-no-git"], output: JSON_CTX, stdout: capture(), clock: FIXED_CLOCK });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Run `new` in JSON mode and return the parsed `data` payload plus the exit code. */
function newCmd(args: string[]): { code: number; result: NewResult; stderr: ReturnType<typeof capture> } {
  const stdout = capture();
  const stderr = capture();
  const code = runNew({ root, output: JSON_CTX, args, clock: FIXED_CLOCK, stdout, stderr });
  const envelope = JSON.parse(stdout.text()) as { kind: string; data: NewResult };
  expect(envelope.kind).toBe("new.result");
  return { code, result: envelope.data, stderr };
}

/** Run `new` expecting a thrown {@link LoreError}, returning it for assertions. */
function expectError(args: string[]): LoreError {
  try {
    runNew({ root, output: JSON_CTX, args, clock: FIXED_CLOCK, stdout: capture(), stderr: capture() });
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    return err as LoreError;
  }
  throw new Error("expected a LoreError, but runNew returned");
}

describe("lore new — scaffolding a known type", () => {
  test("writes to the conventional per-type path and returns id/path/type", () => {
    const { code, result } = newCmd(["adr", "Use soft deletes"]);
    expect(code).toBe(0);
    expect(result).toEqual({ id: "adr/0001-use-soft-deletes", path: "docs/adr/0001-use-soft-deletes.md", type: "ADR" });
    expect(existsSync(join(root, "docs/adr/0001-use-soft-deletes.md"))).toBe(true);
  });

  test("accepts a case-insensitive type token and writes the canonical type", () => {
    const { result } = newCmd(["ARC", "Bulk archive orders"]);
    expect(result.type).toBe("Arc");
    expect(result.path).toBe("docs/arcs/bulk-archive-orders.md");
    expect(readFileSync(join(root, result.path), "utf8")).toContain("type: Arc");
  });

  test("a DEPRECATED ALIAS token writes the canonical type into the ALIAS's directory (LCLI-554, ODOC-262)", () => {
    // `lore new Story` must keep working for an existing caller, and the document it writes is
    // an Arc: the canonical `type:` and Arc's own body template (managed block included). The
    // DIRECTORY follows the matched spelling until 1.0.0 (ODOC-262, LCLI-570): 0.9.0 wrote
    // docs/arcs/ here, which broke lore's own README quickstart and a consumer asserting the folder.
    const { result } = newCmd(["Story", "Retire the old spelling"]);
    expect(result.type).toBe("Arc");
    expect(result.path).toBe("docs/stories/retire-the-old-spelling.md");
    expect(result.id).toBe("stories/retire-the-old-spelling");
    const written = readFileSync(join(root, result.path), "utf8");
    expect(written).toContain("type: Arc");
    expect(written).not.toContain("type: Story");
    expect(written).toContain("<!-- lore:tasks:begin -->");
  });

  test("the Story spelling picks docs/stories/ in ANY case, and arc keeps docs/arcs/ (ODOC-262)", () => {
    for (const [i, token] of ["story", "STORY", "sToRy"].entries()) {
      const { result } = newCmd([token, `Case probe ${i}`]);
      expect(result.type).toBe("Arc");
      expect(result.path).toBe(`docs/stories/case-probe-${i}.md`);
    }
    const { result } = newCmd(["arc", "Canonical probe"]);
    expect(result.type).toBe("Arc");
    expect(result.path).toBe("docs/arcs/canonical-probe.md");
  });

  test("scaffolds Attested Computation under its slug with its schema and conventional heading", () => {
    const { code, result } = newCmd(["attested computation", "Revenue for fiscal year"]);
    expect(code).toBe(0);
    expect(result).toEqual({
      id: "attested-computation/revenue-for-fiscal-year",
      path: "docs/attested-computation/revenue-for-fiscal-year.md",
      type: "Attested Computation",
    });
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain(
      "# yaml-language-server: $schema=../../.opum/context/schemas/attested-computation.schema.json",
    );
    expect(raw).toContain("runtime: TODO\n");
    expect(raw).toContain("# Computation\n");
  });

  test("the hyphenated slug scaffolds the canonical type, not a warn-only unknown (LCLI-534 AC#2)", () => {
    // The failure mode this task found: `lore new attested-computation` wrote the slug VERBATIM as
    // the type, so the doc was never schema-validated -- `lore validate` emitted only an
    // unknown-type WARNING and every gate passed at exit 0. The end-to-end assertion is that the
    // scaffolded doc now carries the canonical type and produces NO warning at all.
    const { result } = newCmd(["attested-computation", "Revenue probe"]);
    expect(result.type).toBe("Attested Computation");
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain("type: Attested Computation");
    expect(raw).toContain("# yaml-language-server: $schema=");
    expect(raw).toContain("runtime:");

    const warnings = new WarningCollector();
    loadBundle(join(root, "docs"), { warnings });
    expect(warnings.list().filter((w) => String(w).includes("unknown type"))).toEqual([]);
  });

  test("the hyphenated and space-separated spellings scaffold identically (LCLI-534)", () => {
    // `attested computation` already worked; the slug form must reach the same place rather than
    // merely stop warning.
    const hyphen = newCmd(["attested-computation", "Probe one"]);
    const spaced = newCmd(["attested computation", "Probe two"]);
    expect(hyphen.result.type).toBe(spaced.result.type);
    const norm = (p: string): string =>
      readFileSync(join(root, p), "utf8")
        .replace(/probe-(one|two)/g, "X")
        .replace(/Probe (one|two)/g, "X");
    expect(norm(hyphen.result.path)).toBe(norm(spaced.result.path));
  });

  test("the new doc loads cleanly: loadBundle yields no warnings (AC#1)", () => {
    newCmd(["reference", "Orders table"]);
    const warnings = new WarningCollector();
    const graph = loadBundle(join(root, "docs"), { warnings });
    expect(graph.concepts.has("reference/orders-table")).toBe(true);
    expect(warnings.list()).toEqual([]);
  });

  test("an OKF 0.2 bundle stamps generated provenance from lore's package version", () => {
    const { result } = newCmd(["reference", "Orders table"]);
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain(`generated:\n  by: lore/${VERSION}\n  at: 2026-06-25T12:00:00.000Z\n`);
    expect(raw).not.toContain("timestamp:");
  });

  test("a declared OKF 0.1 bundle still stamps timestamp and never generated", () => {
    writeFileSync(join(root, "docs/index.md"), '---\ntype: Reference\nokf_version: "0.1"\n---\n# Documentation\n');
    const { result } = newCmd(["reference", "Legacy orders"]);
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain("timestamp: 2026-06-25T12:00:00.000Z\n");
    expect(raw).not.toContain("generated:");
  });

  test("a multi-word profile-declared type (e.g. 'QA Plan') scaffolds under its slug directory", () => {
    // Regression: VALID_TYPE forbids spaces, but a profile-declared multi-word type must scaffold —
    // landing under docs/<slug>/ and rendering its declared template (LORE-46 AC#7).
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.1"',
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        'timestamp = { kind = "datetime" }',
        "[[types]]",
        'name = "QA Plan"',
        'template = "qa-plan.md"',
      ].join("\n"),
    );
    writeFileSync(join(root, ".opum/context/templates/qa-plan.md"), "\n# {{title}}\n\n## Coverage\n");
    const { code, result } = newCmd(["QA Plan", "Checkout suite"]);
    expect(code).toBe(0);
    expect(result.type).toBe("QA Plan");
    expect(result.path).toBe("docs/qa-plan/checkout-suite.md");
    const text = readFileSync(join(root, result.path), "utf8");
    expect(text).toContain("type: QA Plan");
    expect(text).toContain("## Coverage"); // the profile-declared template was rendered
  });

  test("a profile-declared type's sections are SCAFFOLDED, not just enforced (LCLI-535)", () => {
    // The tool's own scaffold emitted a file the tool's own validator immediately rejected:
    // `sections` are enforced by `lore validate` but were never written by `lore new`.
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.2"',
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        "[[types]]",
        'name = "Feature"',
        'sections = ["Problem", "Behaviour", "Acceptance criteria"]',
      ].join("\n"),
    );
    const { result } = newCmd(["feature", "Probe feature"]);
    const text = readFileSync(join(root, result.path), "utf8");
    for (const section of ["## Problem", "## Behaviour", "## Acceptance criteria"]) {
      expect(text).toContain(section);
    }
  });

  test("a scaffolded profile type passes lore validate immediately (LCLI-535)", () => {
    // The property that actually matters, asserted through the VALIDATOR rather than by string
    // match: a fix that emitted headings at the wrong depth would satisfy the test above and
    // still fail here, because required sections are matched at `##` only.
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.2"',
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        "[[types]]",
        'name = "Feature"',
        'sections = ["Problem", "Behaviour"]',
      ].join("\n"),
    );
    const { result } = newCmd(["feature", "Probe feature"]);
    const report = validateConceptText(
      result.path,
      readFileSync(join(root, result.path), "utf8"),
      loadProfile({ root }),
    );
    expect(report.findings.filter((f) => f.rule === "required-section")).toEqual([]);
  });

  test("a profile-declared type with NO sections still gets the generic body (LCLI-535)", () => {
    // Guards the other side of the branch: section scaffolding must not swallow the generic
    // fallback for a type that declares none.
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.2"',
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        "[[types]]",
        'name = "Memo"',
      ].join("\n"),
    );
    const { result } = newCmd(["memo", "Probe memo"]);
    const text = readFileSync(join(root, result.path), "utf8");
    expect(text).toContain("Describe this Memo here.");
    expect(text).not.toContain("## ");
  });

  test("--summary and --tags land on the frontmatter", () => {
    const { result } = newCmd([
      "story",
      "Bulk archive",
      "--summary",
      "Archive old orders.",
      "--tags",
      "retention,orders",
    ]);
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain("summary: Archive old orders.");
    expect(raw).toContain("- retention");
    expect(raw).toContain("- orders");
  });

  test("--out overrides the computed path (inside the repo, .md appended)", () => {
    const { result } = newCmd(["reference", "Orders table", "--out", "docs/reference/custom"]);
    expect(result.path).toBe("docs/reference/custom.md");
    expect(existsSync(join(root, "docs/reference/custom.md"))).toBe(true);
  });

  test("the inline --flag=value form is accepted", () => {
    const { result } = newCmd(["reference", "Orders table", "--out=docs/reference/inline"]);
    expect(result.path).toBe("docs/reference/inline.md");
  });

  test("a `--` terminator lets a title begin with a dash", () => {
    const { result } = newCmd(["adr", "--", "-5 minute timeout"]);
    expect(result.path).toBe("docs/adr/0001-5-minute-timeout.md");
    // The dash-leading title is YAML-quoted structurally (never corrupts the frontmatter).
    expect(readFileSync(join(root, result.path), "utf8")).toContain('title: "-5 minute timeout"');
  });

  test("a trimmed title: surrounding whitespace is dropped from frontmatter and slug alike", () => {
    const { result } = newCmd(["adr", "  Soft deletes  "]);
    expect(result.path).toBe("docs/adr/0001-soft-deletes.md");
    expect(readFileSync(join(root, result.path), "utf8")).toContain("title: Soft deletes\n");
  });

  test("a --var shadowing an auto token is ignored with a warning, not silently dropped", () => {
    const { stderr } = newCmd(["adr", "Real Title", "--var", "title=Ignored"]);
    expect(stderr.text()).toContain("ignoring --var title");
    expect(readFileSync(join(root, "docs/adr/0001-real-title.md"), "utf8")).toContain("title: Real Title");
  });
});

describe("lore new — stamps the OKF `resource` from the profile's resource_base (LORE-47 / AC#4)", () => {
  /** Overwrite the scaffolded profile with one declaring a resource_base and the story types under test. */
  function writeResourceProfile(resourceBase: string): void {
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.1"',
        `resource_base = "${resourceBase}"`,
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "summary = {}",
        'timestamp = { kind = "datetime" }',
        "[[types]]",
        'name = "Reference"',
        "[[types]]",
        'name = "ADR"',
      ].join("\n"),
    );
  }

  test("stamps a `resource` link joining resource_base to the new doc's repo-relative path", () => {
    writeResourceProfile("https://docs.example.com/");
    const { result } = newCmd(["reference", "Orders table"]);
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain("resource: https://docs.example.com/docs/reference/orders-table.md");
    // It loads back clean — `resource` is a recognized OKF key, not a warned extra.
    const warnings = new WarningCollector();
    loadBundle(join(root, "docs"), { warnings });
    expect(warnings.list()).toEqual([]);
  });

  test("with no resource_base set, `lore new` output is byte-identical to before (no resource line)", () => {
    // The scaffolded (commented) profile leaves resource_base empty → the default behavior.
    const { result } = newCmd(["adr", "Use soft deletes"]);
    expect(readFileSync(join(root, result.path), "utf8")).not.toContain("resource:");
  });
});

describe("lore new adr — auto-numbers to the existing NNNN- convention (LCLI-373)", () => {
  test("the first ADR in an empty/nonexistent docs/adr/ gets 0001-", () => {
    const { result } = newCmd(["adr", "First decision"]);
    expect(result.path).toBe("docs/adr/0001-first-decision.md");
  });

  test("a later ADR continues one past the highest existing NNNN- prefix, gaps and all", () => {
    mkdirSync(join(root, "docs/adr"), { recursive: true });
    writeFileSync(join(root, "docs/adr/0001-first.md"), "");
    writeFileSync(join(root, "docs/adr/0002-second.md"), "");
    writeFileSync(join(root, "docs/adr/0010-tenth.md"), ""); // a gap above 2 -- the max wins, not the count
    const { result } = newCmd(["adr", "Eleventh decision"]);
    expect(result.path).toBe("docs/adr/0011-eleventh-decision.md");
  });

  test("--out bypasses auto-numbering entirely, matching every other type", () => {
    const { result } = newCmd(["adr", "Manual path", "--out", "docs/adr/custom-name"]);
    expect(result.path).toBe("docs/adr/custom-name.md");
  });

  test("a non-ADR type is never numbered", () => {
    mkdirSync(join(root, "docs/reference"), { recursive: true });
    writeFileSync(join(root, "docs/reference/0001-decoy.md"), ""); // an ADR-shaped name elsewhere must not leak in
    const { result } = newCmd(["reference", "Plain reference"]);
    expect(result.path).toBe("docs/reference/plain-reference.md");
  });
});

describe("lore new — user templates override built-ins (AC#2)", () => {
  test("a .opum/context/templates/<type>.md body is used instead of the built-in", () => {
    writeFileSync(join(root, ".opum/context/templates/reference.md"), "\n# {{title}}\n\nOwner: {{owner}}\n");
    const { result } = newCmd(["reference", "Orders table", "--var", "owner=payments"]);
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).toContain("Owner: payments");
    expect(raw).not.toContain("## Details"); // the built-in section is gone
    // lore still owns the frontmatter + modeline even when the body is user-supplied.
    expect(raw).toContain("type: Reference");
    expect(raw).toContain("yaml-language-server");
  });

  test("--template <name> selects a differently-named template file", () => {
    writeFileSync(join(root, ".opum/context/templates/rich.md"), "\n# {{title}}\n\nfrom rich template\n");
    const { result } = newCmd(["reference", "Orders table", "--template", "rich"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("from rich template");
  });

  test("--template <name> and <name>.md resolve the SAME file (LCLI-536 AC#1)", () => {
    // Both spellings against ONE fixture, in one test, because the criterion is their EQUALITY --
    // two separate tests each passing would not prove they agree.
    writeFileSync(join(root, ".opum/context/templates/rich.md"), "\n# {{title}}\n\nfrom rich template\n");
    // Identical title, different --out: the rendered body interpolates {{title}}, so differing
    // titles would make the two files differ for a reason that has nothing to do with the flag.
    const bare = newCmd(["reference", "Same title", "--template", "rich", "--out", "docs/reference/a"]);
    const dotted = newCmd(["reference", "Same title", "--template", "rich.md", "--out", "docs/reference/b"]);
    const read = (p: string): string => readFileSync(join(root, p), "utf8");
    expect(read(dotted.result.path)).toBe(read(bare.result.path));
    expect(read(dotted.result.path)).toContain("from rich template");
  });

  test("neither spelling's not-found hint suggests a doubled extension (LCLI-536 AC#2)", () => {
    for (const spelling of ["missing", "missing.md"]) {
      const err = expectError(["reference", "Orders table", "--template", spelling]);
      expect(err.type).toBe("not_found");
      expect(err.hint).toContain(".opum/context/templates/missing.md");
      expect(err.hint).not.toContain("missing.md.md");
    }
  });

  test("--template <name>.md resolves the same file as <name> (LCLI-536)", () => {
    // The regression: `--template` never stripped a trailing `.md` (the profile-declared
    // `template` has since LORE-185), so `.md` was appended to a name that already had one and
    // lore looked for `rich.md.md` — failing even though the exact file the user named exists.
    writeFileSync(join(root, ".opum/context/templates/rich.md"), "\n# {{title}}\n\nfrom rich template\n");
    const { result } = newCmd(["reference", "Orders table", "--template", "rich.md"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("from rich template");
  });

  test("a missing --template's hint names the real file, not a doubled one (LCLI-536)", () => {
    // Asserted separately from resolution above: the hint told the user to create
    // `.opum/context/templates/missing.md.md`, which would have made the error PERMANENT for anyone who
    // followed it. A fix that resolved correctly but left the hint doubled reddens only this test.
    const err = expectError(["reference", "Orders table", "--template", "missing.md"]);
    expect(err.type).toBe("not_found");
    expect(err.hint).toContain(".opum/context/templates/missing.md");
    expect(err.hint).not.toContain("missing.md.md");
    expect(err.input).toMatchObject({ path: ".opum/context/templates/missing.md" });
    // The message still echoes what the user actually typed.
    expect(err.message).toContain('"missing.md"');
  });

  test("--template '.md' is left intact rather than reduced to an empty stem (LCLI-536)", () => {
    // Stripping unconditionally would turn `.md` into "" and resolve `.opum/context/templates/.md`.
    const err = expectError(["reference", "Orders table", "--template", ".md"]);
    expect(err.type).toBe("not_found");
    expect(err.hint).toContain(".opum/context/templates/.md.md");
  });

  test("a canonical-case template file (Reference.md) is honored on case-sensitive filesystems", () => {
    // The default lookup tries the type's canonical case before lowercasing, so a user template
    // named with the documented `<type>` spelling overrides the built-in even on Linux/CI.
    writeFileSync(join(root, ".opum/context/templates/Reference.md"), "\n# {{title}}\n\ncanonical-case template\n");
    const { result } = newCmd(["reference", "Orders table"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("canonical-case template");
  });

  test("an explicit mixed-case --template resolves its mixed-case file", () => {
    writeFileSync(join(root, ".opum/context/templates/Rich.md"), "\n# {{title}}\n\nfrom Rich\n");
    const { result } = newCmd(["reference", "Orders table", "--template", "Rich"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("from Rich");
  });

  test("an explicit --template that does not exist is a not_found error", () => {
    const err = expectError(["reference", "Orders table", "--template", "missing"]);
    expect(err.type).toBe("not_found");
    expect(err.message).toContain("missing");
  });

  test("an unfilled {{var}} in a user template fails loud (validation, exit 6)", () => {
    writeFileSync(join(root, ".opum/context/templates/reference.md"), "\n# {{title}}\n\nOwner: {{owner}}\n");
    const err = expectError(["reference", "Orders table"]);
    expect(err.type).toBe("validation");
    expect(err.message).toContain("{{owner}}");
  });

  test("a template beginning with its own frontmatter fence fails loud (LCLI-372, validation, exit 6), not silently written as a double-frontmatter file", () => {
    writeFileSync(
      join(root, ".opum/context/templates/reference.md"),
      "---\ntype: Reference\ntitle: PLACEHOLDER\nsummary: PLACEHOLDER\ntags: []\n---\n# {{title}}\n\nbody\n",
    );
    const err = expectError(["reference", "Orders table"]);
    expect(err.type).toBe("validation");
    expect(err.message).toMatch(/\.opum\/context\/templates\/reference\.md/i);
    expect(err.message).toContain("---");
    // Confirm nothing was written -- the check happens before renderBody, not after.
    expect(existsSync(join(root, "docs/reference/orders-table.md"))).toBe(false);
  });
});

describe("lore new — --template is confined to .opum/context/templates/ (LORE-72)", () => {
  test("regression: a `..`-traversal --template value is refused, never reads or embeds the outside file", () => {
    // Reproduces the task's own live repro shape (`--template ../../../../../../tmp/outside_secret`):
    // a relative path climbing out of .opum/context/templates/ to an arbitrary file elsewhere on disk.
    const outsideDir = mkdtempSync(join(tmpdir(), "lore-new-outside-"));
    const secretPath = join(outsideDir, "outside_secret.md");
    writeFileSync(secretPath, "SUPER SECRET DATA — must never leak into a generated concept\n");
    const traversal = relative(join(root, ".opum/context/templates"), secretPath).replace(/\.md$/, "");

    const err = expectError(["adr", "Test", "--template", traversal, "--out", "docs/adr/test.md"]);
    expect(err.type).toBe("usage");
    expect(err.message).toContain("escape");
    // No partial artifact was ever written — the traversal is refused before any file is created.
    expect(existsSync(join(root, "docs/adr/test.md"))).toBe(false);

    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("an absolute-path --template value is refused", () => {
    const err = expectError(["adr", "Test", "--template", "/etc/passwd"]);
    expect(err.type).toBe("usage");
    expect(err.message).toContain("absolute");
  });

  test("a Windows-style absolute --template value is refused regardless of host platform", () => {
    const err = expectError(["adr", "Test", "--template", "C:\\Windows\\System32\\drivers\\etc\\hosts"]);
    expect(err.type).toBe("usage");
  });

  test("a name merely starting with `..` (not a real `..` segment) is a legitimate template, not a false escape", () => {
    // Mirrors the same distinction --out's own confinement guard already makes: `..custom` is one
    // real path segment, not a parent-directory escape.
    writeFileSync(
      join(root, ".opum/context/templates/..custom.md"),
      "\n# {{title}}\n\nfrom dotdot-prefixed template\n",
    );
    const { result } = newCmd(["adr", "Title", "--template", "..custom"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("from dotdot-prefixed template");
  });

  test("a nested traversal (subdir then climbing back out) is refused the same way", () => {
    const err = expectError(["adr", "Test", "--template", "sub/../../../outside"]);
    expect(err.type).toBe("usage");
    expect(err.message).toContain("escape");
  });

  test("regression: a Windows-style backslash traversal is refused on every host, not just win32 (LORE-185)", () => {
    // Before LORE-185, this function resolved with the host path module and never normalized
    // backslashes, so `--template ..\\..\\secret` only actually escaped on a real win32 run — a
    // POSIX host (like this test, CI's default) saw one inert, non-traversing filename segment
    // and let it through. The shared `templateConfinementViolation` predicate (moved from
    // `core/profile.ts`'s own backslash-normalizing implementation) now catches it everywhere.
    const err = expectError(["adr", "Test", "--template", "..\\..\\secret"]);
    expect(err.type).toBe("usage");
    expect(err.message).toContain("escape");
  });
});

describe("lore new — --template refuses to read through a symlink (LORE-91)", () => {
  let outsideDir: string;
  let secretPath: string;

  beforeEach(() => {
    outsideDir = mkdtempSync(join(tmpdir(), "lore-new-outside-"));
    secretPath = join(outsideDir, "outside_secret.md");
    writeFileSync(secretPath, "SUPER SECRET DATA — must never leak into a generated concept\n");
  });
  afterEach(() => {
    rmSync(outsideDir, { recursive: true, force: true });
  });

  // POSIX-only, matching this codebase's existing symlink tests' own skip guard (e.g. init.test.ts).
  test.skipIf(process.platform === "win32")(
    "regression: a symlinked template at the top level is refused, never reads or embeds the outside file (AC#1)",
    () => {
      symlinkSync(secretPath, join(root, ".opum/context/templates/evil.md"));
      const err = expectError(["adr", "Test", "--template", "evil", "--out", "docs/adr/test-evil.md"]);
      expect(err.type).toBe("conflict");
      expect(err.message.toLowerCase()).toContain("symlink");
      // No partial artifact was ever written, and the built-in template was never silently used instead (AC#3).
      expect(existsSync(join(root, "docs/adr/test-evil.md"))).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "regression: a symlinked template nested in a subdirectory is refused the same way (AC#2)",
    () => {
      mkdirSync(join(root, ".opum/context/templates/sub"), { recursive: true });
      symlinkSync(secretPath, join(root, ".opum/context/templates/sub/evil.md"));
      const err = expectError(["adr", "Test", "--template", "sub/evil", "--out", "docs/adr/test-evil.md"]);
      expect(err.type).toBe("conflict");
      expect(err.message.toLowerCase()).toContain("symlink");
      expect(existsSync(join(root, "docs/adr/test-evil.md"))).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a symlinked template directory ancestor is refused too, not just the final file (AC#1/AC#2)",
    () => {
      symlinkSync(outsideDir, join(root, ".opum/context/templates/sub"));
      const err = expectError(["adr", "Test", "--template", "sub/evil", "--out", "docs/adr/test-evil.md"]);
      expect(err.type).toBe("conflict");
      expect(err.message.toLowerCase()).toContain("symlink");
      expect(existsSync(join(root, "docs/adr/test-evil.md"))).toBe(false);
    },
  );

  test("a profile-declared template that is a real file is read normally (AC#2/AC#4)", () => {
    // A non-symlinked declared template is unaffected by LORE-185's AC#2 widening — the check only
    // ever refuses an actual symlink, never a real file.
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      '[profile]\nname = "custom"\nokf_version = "0.1"\n\n[base.fields]\ntype = { required = true }\n\n[[types]]\nname = "ADR"\ntemplate = "declared"\n',
    );
    writeFileSync(
      join(root, ".opum/context/templates/declared.md"),
      "\n# {{title}}\n\nfrom a real declared template\n",
    );
    const { result } = newCmd(["adr", "Title"]);
    expect(readFileSync(join(root, result.path), "utf8")).toContain("from a real declared template");
  });

  test.skipIf(process.platform === "win32")(
    "regression: a SYMLINKED profile-declared template is now refused too (LORE-185 AC#2)",
    () => {
      // Before LORE-185, `checkSymlink` was scoped to the explicit --template flag only (LORE-91
      // AC#4) and a profile-declared template's symlink was silently followed. LORE-185 widens the
      // refusal to the declared source too, closing that asymmetry.
      writeFileSync(
        join(root, ".opum/context/profile.toml"),
        '[profile]\nname = "custom"\nokf_version = "0.1"\n\n[base.fields]\ntype = { required = true }\n\n[[types]]\nname = "ADR"\ntemplate = "declared"\n',
      );
      symlinkSync(secretPath, join(root, ".opum/context/templates/declared.md"));
      const err = expectError(["adr", "Title"]);
      expect(err.type).toBe("conflict");
      expect(err.message.toLowerCase()).toContain("symlink");
    },
  );
});

describe("lore new — a profile-declared `template` traversal is rejected (LORE-139)", () => {
  test("regression: a profile type whose declared template contains `../` fails, never reads or embeds the outside file", () => {
    // Reproduces the task's own live repro: a .opum/context/profile.toml type declaring a `template`
    // that climbs out of `.opum/context/templates/` to an arbitrary file elsewhere on disk. Unlike the
    // explicit --template flag, this is repo config lore.ts previously trusted with no
    // confinement check at all — profile.ts now rejects it at profile PARSE time.
    const outsideDir = mkdtempSync(join(tmpdir(), "lore-new-outside-"));
    const secretPath = join(outsideDir, "leak.md");
    writeFileSync(secretPath, "SUPER SECRET DATA — must never leak into a generated concept\n");
    // Normalize to `/` before writing it into the TOML: `relative()` returns `\`-separated
    // segments on Windows, and splicing THOSE raw into a TOML basic (double-quoted) string would
    // have the TOML parser itself consume the backslashes as escapes (e.g. `\.` -> `.`), silently
    // mangling the value into a harmless non-traversal string — a test-harness-only bug (caught by
    // an independent review) that would falsely mask this test's own regression coverage on CI's
    // windows-latest leg, NOT a gap in `assertTemplateConfined` itself (which already normalizes
    // `\` to `/` on the production side before checking).
    const traversal = relative(join(root, ".opum/context/templates"), secretPath)
      .replace(/\.md$/, "")
      .split(sep)
      .join("/");

    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "custom"',
        'okf_version = "0.1"',
        "",
        "[base.fields]",
        "type = { required = true }",
        "",
        "[[types]]",
        'name = "ADR"',
        `template = "${traversal}"`,
      ].join("\n"),
    );

    const err = expectError(["adr", "Test", "--out", "docs/adr/test.md"]);
    expect(err.type).toBe("validation");
    expect(err.message.toLowerCase()).toContain("escape");
    // No partial artifact was ever written — the traversal is refused before any file is created.
    expect(existsSync(join(root, "docs/adr/test.md"))).toBe(false);

    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("regression: a profile type whose declared template is an absolute path fails the same way", () => {
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      '[profile]\nname = "custom"\nokf_version = "0.1"\n\n[base.fields]\ntype = { required = true }\n\n[[types]]\nname = "ADR"\ntemplate = "/etc/passwd"\n',
    );
    const err = expectError(["adr", "Test"]);
    expect(err.type).toBe("validation");
    expect(err.message.toLowerCase()).toContain("absolute");
  });
});

describe("lore new — unknown types are accepted (OKF tolerance)", () => {
  test("an unknown type scaffolds under its lowercased name, warns, and omits the modeline", () => {
    const { code, result, stderr } = newCmd(["Decision", "Pick a queue"]);
    expect(code).toBe(0);
    expect(result).toEqual({ id: "decision/pick-a-queue", path: "docs/decision/pick-a-queue.md", type: "Decision" });
    const raw = readFileSync(join(root, result.path), "utf8");
    expect(raw).not.toContain("yaml-language-server");
    expect(stderr.text()).toContain('unknown type "Decision"');
  });
});

describe("lore new — `profile.strict_types` makes an unknown type an unconditional error (LCLI-538)", () => {
  function enableStrictTypes(): void {
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      [
        "[profile]",
        'name = "demo"',
        'okf_version = "0.1"',
        "strict_types = true",
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "[[types]]",
        'name = "ADR"',
      ].join("\n"),
    );
  }

  test("an unknown type is a validation error (exit 6), naming the valid set", () => {
    enableStrictTypes();
    const err = expectError(["Decision", "Pick a queue"]);
    expect(err.type).toBe("validation");
    expect(err.message).toContain('unknown type "Decision"');
    expect(err.message).toContain("strict_types");
    expect(err.message).toContain("known types: ADR");
    // Rejected before any write: never a half-written scaffold left on disk.
    expect(existsSync(join(root, "docs/decision/pick-a-queue.md"))).toBe(false);
  });

  test("a known (profile-declared) type is unaffected", () => {
    enableStrictTypes();
    const { code, result } = newCmd(["adr", "Use soft deletes"]);
    expect(code).toBe(0);
    expect(result.type).toBe("ADR");
  });

  test("AC#3: with the knob absent (the default scaffolded profile), an unknown type is still only a warning", () => {
    // No enableStrictTypes() call: the default `lore init` profile leaves strict_types unset.
    const { code, stderr } = newCmd(["Decision", "Pick a queue"]);
    expect(code).toBe(0);
    expect(stderr.text()).toContain('unknown type "Decision"');
  });
});

describe("lore new — never clobbers an existing target (exit 5)", () => {
  // Uses "reference" rather than "adr": ADR auto-numbers each new file to a fresh, unused
  // ordinal (LCLI-373), so two "adr" runs with the same title no longer collide on their own —
  // that behavior gets its own dedicated tests below. The never-clobber mechanism this block
  // tests is not ADR-specific, so a type without special numbering isolates it correctly.
  test("a second run at the same path is a conflict, not an overwrite", () => {
    newCmd(["reference", "Orders table"]);
    const before = readFileSync(join(root, "docs/reference/orders-table.md"), "utf8");

    const err = expectError(["reference", "Orders table"]);
    expect(err.type).toBe("conflict");
    expect(readFileSync(join(root, "docs/reference/orders-table.md"), "utf8")).toBe(before);
  });

  test("a directory occupying the target path is a conflict, not a crash", () => {
    mkdirSync(join(root, "docs/reference/orders-table.md"), { recursive: true });
    expect(expectError(["reference", "Orders table"]).type).toBe("conflict");
  });
});

describe("lore new — usage errors (exit 2)", () => {
  test("a missing type is a usage error", () => {
    expect(expectError([]).type).toBe("usage");
  });

  test("regression: a missing type is still a usage error even with a syntactically invalid .opum/context/profile.toml (LORE-227)", () => {
    // Before LORE-227, `loadProfile` ran before `parseNewArgs`, so a broken profile.toml's
    // `validation` error (profile.ts's parseToml) masked this obvious usage mistake. Argument
    // parsing must win regardless of profile state — no positionals is never a config problem.
    writeFileSync(join(root, ".opum/context/profile.toml"), "a = = 1");
    const err = expectError([]);
    expect(err.type).toBe("usage");
    expect(err.message).toBe("`opum-context new` needs a type");
    expect(err.message).not.toContain("TOML");
  });

  test("a missing title is a usage error", () => {
    expect(expectError(["adr"]).type).toBe("usage");
  });

  test("an extra positional is a usage error", () => {
    expect(expectError(["adr", "Title", "extra"]).type).toBe("usage");
  });

  test("a malformed --var (no key) is a usage error", () => {
    expect(expectError(["adr", "Title", "--var", "=value"]).type).toBe("usage");
  });

  test("a malformed --var (invalid key) is a usage error", () => {
    expect(expectError(["adr", "Title", "--var", "bad key=x"]).type).toBe("usage");
  });

  test("an unknown long flag is a usage error", () => {
    expect(expectError(["adr", "Title", "--bogus"]).type).toBe("usage");
  });

  test("an unknown short flag is a usage error", () => {
    expect(expectError(["adr", "Title", "-x"]).type).toBe("usage");
  });

  test("a value-taking flag with no value is a usage error", () => {
    expect(expectError(["adr", "Title", "--summary"]).type).toBe("usage");
  });

  test("a title with no slug-able content and no --out is a usage error", () => {
    expect(expectError(["adr", "!!! ---"]).type).toBe("usage");
  });

  test("an --out escaping the repo is a usage error", () => {
    expect(expectError(["adr", "Title", "--out", "../../etc/evil"]).type).toBe("usage");
  });

  test("a type containing path separators is a usage error (no bundle escape)", () => {
    expect(expectError(["../evil", "Title"]).type).toBe("usage");
  });

  test("a bare `-` type is a usage error", () => {
    expect(expectError(["-", "Title"]).type).toBe("usage");
  });

  test("a value-taking flag followed by another flag reports the missing value", () => {
    const err = expectError(["adr", "Title", "--summary", "--tags", "x"]);
    expect(err.type).toBe("usage");
    expect(err.message).toContain("--summary");
  });
});

describe("lore new — output path is confined to the bundle root", () => {
  test("--out outside docs/ is a usage error (no orphaned out-of-bundle file)", () => {
    const err = expectError(["adr", "Title", "--out", "src/notes.md"]);
    expect(err.type).toBe("usage");
    expect(existsSync(join(root, "src/notes.md"))).toBe(false);
  });

  test("--out onto the reserved root index docs/index.md is a usage error", () => {
    const before = readFileSync(join(root, "docs/index.md"), "utf8");
    expect(expectError(["reference", "Home", "--out", "docs/index.md"]).type).toBe("usage");
    // The init-owned root index (with okf_version) is untouched.
    expect(readFileSync(join(root, "docs/index.md"), "utf8")).toBe(before);
  });

  test("regression: --out onto a nested index.md/log.md basename is a usage error, matching assertNotReservedStem (LORE-114)", () => {
    const indexErr = expectError(["reference", "Sub Home", "--out", "docs/sub/index.md"]);
    expect(indexErr.type).toBe("usage");
    expect(indexErr.message).toContain("reserved, machine-generated file name");
    expect(existsSync(join(root, "docs/sub/index.md"))).toBe(false);

    const logErr = expectError(["reference", "Sub Log", "--out", "docs/sub/log.md"]);
    expect(logErr.type).toBe("usage");
    expect(logErr.message).toContain("reserved, machine-generated file name");
    expect(existsSync(join(root, "docs/sub/log.md"))).toBe(false);
  });

  test("regression: a default-path (no --out) title slugifying to index or log is a usage error, matching assertNotReservedStem (LORE-174)", () => {
    const indexErr = expectError(["reference", "Index"]);
    expect(indexErr.type).toBe("usage");
    expect(indexErr.message).toContain("reserved, machine-generated file name");
    expect(existsSync(join(root, "docs/reference/index.md"))).toBe(false);

    const logErr = expectError(["reference", "Log"]);
    expect(logErr.type).toBe("usage");
    expect(logErr.message).toContain("reserved, machine-generated file name");
    expect(existsSync(join(root, "docs/reference/log.md"))).toBe(false);
  });

  test("a path segment merely starting with `..` is confined by docs/, not the escape guard", () => {
    // `..notes` is a real segment, not a `..` parent escape: outside docs/ it fails the bundle
    // check (not a false 'escapes the repo'), and under docs/ it is a legitimate directory name.
    expect(expectError(["adr", "Title", "--out", "..notes/x"]).type).toBe("usage");
    const { result } = newCmd(["adr", "Title", "--out", "docs/..notes/x"]);
    expect(result.path).toBe("docs/..notes/x.md");
  });

  // POSIX-only, matching this codebase's existing symlink tests' own skip guard (e.g. init.test.ts).
  test.skipIf(process.platform === "win32")(
    "regression: docs/evil symlinked outside the bundle refuses --out through it, no file appears outside docs/ (LORE-93)",
    () => {
      // Reproduces the filing task's own live repro: `lore new reference "New Evil Doc"
      // --out docs/evil/newevil.md` against a docs/evil -> outside-directory symlink.
      const outsideDir = mkdtempSync(join(tmpdir(), "lore-new-outside-"));
      try {
        symlinkSync(outsideDir, join(root, "docs/evil"));
        const err = expectError(["reference", "New Evil Doc", "--out", "docs/evil/newevil.md"]);
        expect(err.type).toBe("conflict");
        expect(err.message.toLowerCase()).toContain("symlink");
        expect(existsSync(join(outsideDir, "newevil.md"))).toBe(false);
        expect(existsSync(join(root, "docs/evil"))).toBe(true); // the pre-existing symlink itself survives
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    },
  );
});

describe("lore new — output rendering", () => {
  test("plain mode prints a single created line", () => {
    const stdout = capture();
    runNew({
      root,
      output: { mode: "plain", color: false },
      args: ["adr", "Use soft deletes"],
      clock: FIXED_CLOCK,
      stdout,
    });
    expect(stdout.lines()).toEqual(["created docs/adr/0001-use-soft-deletes.md"]);
  });

  test("pretty mode summarizes the created concept", () => {
    const stdout = capture();
    runNew({
      root,
      output: { mode: "pretty", color: false },
      args: ["adr", "Use soft deletes"],
      clock: FIXED_CLOCK,
      stdout,
    });
    expect(stdout.text()).toContain("Created ADR adr/0001-use-soft-deletes");
  });
});
