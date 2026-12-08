import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProfileInventory } from "../src/core/ladybug-source";
import {
  compileProfile,
  defaultProfile,
  loadProfile,
  PROFILE_JSON_REL_PATH,
  PROFILE_REL_PATH,
  parseProfile,
  profileForBundle,
  slugForTypeName,
  templateConfinementViolation,
} from "../src/core/profile";
import { validateFrontmatter } from "../src/core/schema";
import { LoreError, WarningCollector } from "../src/errors";

/** Assert `fn` throws a `validation` {@link LoreError}, returning it for further assertions. */
function expectValidation(fn: () => unknown): LoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    expect((err as LoreError).type).toBe("validation");
    return err as LoreError;
  }
  throw new Error("expected a validation LoreError, but the call returned");
}

describe("slugForTypeName — LOWER-KEBAB slug (AC#7)", () => {
  test("single-word story types slug to their lower-cased name (filenames unchanged)", () => {
    expect(slugForTypeName("ADR")).toBe("adr");
    expect(slugForTypeName("Reference")).toBe("reference");
    expect(slugForTypeName("Runbook")).toBe("runbook");
  });

  test("a multi-word type name slugs to lower-kebab — 'QA Plan' -> 'qa-plan'", () => {
    expect(slugForTypeName("QA Plan")).toBe("qa-plan");
    expect(slugForTypeName("Test  Plan")).toBe("test-plan"); // collapses runs of whitespace
    expect(slugForTypeName("Bug/Fix!")).toBe("bug-fix"); // non-alphanumerics collapse, edges trim
  });

  test("a name with no alphanumeric content slugs to the empty string (rejected at load)", () => {
    expect(slugForTypeName("---")).toBe("");
  });
});

describe("defaultProfile — the built-in story convention (AC#3)", () => {
  test("compiles the story types, then Constitution, Constants and Standard, then OKF 0.2 Attested Computation", () => {
    expect([...defaultProfile().types.keys()]).toEqual([
      "Epic",
      "Arc",
      "Spec",
      "ADR",
      "Runbook",
      "Reference",
      "Constitution",
      "Constants",
      "Standard",
      "Attested Computation",
    ]);
  });

  test("the built-in OKF 0.1 consumer profile omits the OKF 0.2 spec type but keeps the lore-only types", () => {
    // The 0.1 exclusion is for OKF SPEC families (Attested Computation is OKF 0.2 section 10).
    // Constitution is a lore producer type in no OKF spec, declared on every version (OPAG-425 R1,
    // LCLI-595) -- otherwise every 0.1 or legacy-missing bundle would leave its shape unenforced.
    // Standard joins it there (DEC-167 (3), LCLI-687) for the same reason.
    const legacy = profileForBundle(defaultProfile(), { okfVersion: "0.1", source: "declared" });
    expect([...legacy.types.keys()]).toEqual([
      "Epic",
      "Arc",
      "Spec",
      "ADR",
      "Runbook",
      "Reference",
      "Constitution",
      "Constants",
      "Standard",
    ]);
    expect(legacy.okfVersion).toBe("0.1");
  });

  test("carries okf_version 0.2, Title case, and an empty resource_base", () => {
    const p = defaultProfile();
    expect(p.okfVersion).toBe("0.2");
    expect(p.case).toBe("Title");
    expect(p.resourceBase).toBe("");
    expect(p.name).toBe("story-convention");
  });

  test("never opts into strict_types on a project's behalf (LCLI-538 AC#3)", () => {
    expect(defaultProfile().strictTypes).toBe(false);
  });

  test("canonical key order: base, then Arc's own fields, then the reserved fields LAST", () => {
    // Reserved fields trail per-type fields, matching the order lore emitted before the profile
    // existed (ADR-0011 byte-stability), so an Arc with tasks/specs AND supersedes keeps its
    // on-disk key order. OKF 0.2 `generated` uses the existing append path rather than moving any
    // of these declared fields.
    //
    // ADR-0021's four reserved fields are APPENDED after the supersession pair rather than
    // interleaved, which is what makes them byte-stable: a document that uses none of them
    // serializes to exactly the bytes it did before they existed, because a key that is absent
    // contributes nothing wherever it sits in this list. Asserting the whole list rather than a
    // suffix is deliberate — it fails if a future field is inserted anywhere but the end, which is
    // the only change here that could rewrite every file in a bundle.
    //
    // Constitution's four fields (LCLI-595) sit with the other per-type fields, where the compiler
    // places every type's own fields. A document carrying none of them is byte-identical; one that
    // already used one of these names as a producer-extension key moves it here on its next
    // rewrite. Measured when added: none of lore-cli's docs carry any of the four.
    //
    // Constants (LCLI-596) adds `last_reviewed` and `owner` after them (`version` is already
    // Constitution's). Measured when added: none of lore-cli's docs/ and test/fixtures/ carries either.
    expect(defaultProfile().canonicalKeyOrder).toEqual([
      "type",
      "title",
      "description",
      "tags",
      "summary",
      "timestamp",
      "status",
      "tasks",
      "specs",
      // LCLI-670 (DEC-192 (2)): ADR's own `decisions` field, beside Arc's `specs`. Inserted mid-list
      // rather than appended, which the note above warns about — it is safe here for that note's own
      // reason: a document carrying no `decisions` key serializes to exactly the bytes it did before,
      // because an absent key contributes nothing wherever it sits.
      "decisions",
      "version",
      "ratified",
      "last_amended",
      "amendment_authority",
      "last_reviewed",
      "owner",
      "supersedes",
      "superseded_by",
      "relations",
      "claim_outcome",
      "claim_evidence_level",
      "claim_version",
    ]);
  });

  test("compiling the same profile twice yields byte-identical JSON Schemas (deterministic, ADR-0014)", () => {
    const doc = {
      profile: { name: "t", okf_version: "0.1" },
      base: { fields: { type: { required: true }, title: {}, tags: { kind: "list" } } },
      types: [{ name: "Story", fields: { tasks: { kind: "list" } } }, { name: "ADR" }],
    };
    const emit = () =>
      JSON.stringify([...compileProfile(parseProfile(doc, "t")).types.values()].map((type) => type.jsonSchema));
    expect(emit()).toBe(emit());
  });
});

describe("loadProfile — zero-config and file resolution", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-profile-"));
    mkdirSync(join(root, ".opum/context"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("a missing profile yields the built-in default (zero-config, AC#3)", () => {
    expect(loadProfile({ root }).name).toBe("story-convention");
  });

  test("a profile.toml is loaded and its custom types compiled", () => {
    writeFileSync(
      join(root, ".opum/context", "profile.toml"),
      [
        "[profile]",
        'name = "eck"',
        'okf_version = "0.1"',
        "",
        "[base.fields]",
        "type = { required = true }",
        "title = {}",
        "",
        "[[types]]",
        'name = "PRD"',
        'sections = ["Goal", "Scope"]',
        'template = "prd.md"',
      ].join("\n"),
    );
    const p = loadProfile({ root });
    expect(p.name).toBe("eck");
    expect([...p.types.keys()]).toEqual(["PRD"]);
    expect(p.types.get("PRD")?.requiredSections).toEqual(["Goal", "Scope"]);
    expect(p.types.get("PRD")?.template).toBe("prd.md");
  });

  test("profile.json is read when no profile.toml exists", () => {
    writeFileSync(
      join(root, ".opum/context", "profile.json"),
      JSON.stringify({
        profile: { name: "json-profile", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "Note" }],
      }),
    );
    const p = loadProfile({ root });
    expect(p.name).toBe("json-profile");
    expect([...p.types.keys()]).toEqual(["Note"]);
  });

  test("profile.toml wins over profile.json when both exist", () => {
    writeFileSync(
      join(root, ".opum/context", "profile.toml"),
      '[profile]\nname = "from-toml"\nokf_version = "0.1"\n[base.fields]\ntype = { required = true }\n[[types]]\nname = "T"\n',
    );
    writeFileSync(
      join(root, ".opum/context", "profile.json"),
      JSON.stringify({
        profile: { name: "from-json", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T" }],
      }),
    );
    expect(loadProfile({ root }).name).toBe("from-toml");
  });

  test("a non-directory .opum/context is treated as no profile (falls back to the default)", () => {
    const fileRoot = mkdtempSync(join(tmpdir(), "lore-profile-file-"));
    try {
      mkdirSync(join(fileRoot, ".opum"), { recursive: true }); // the data directory is nested
      writeFileSync(join(fileRoot, ".opum/context"), "not a directory");
      expect(loadProfile({ root: fileRoot }).name).toBe("story-convention");
    } finally {
      rmSync(fileRoot, { recursive: true, force: true });
    }
  });

  test("malformed TOML throws a validation error naming the file", () => {
    writeFileSync(join(root, ".opum/context", "profile.toml"), "this is = = not toml");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toContain(PROFILE_REL_PATH);
  });

  test("an all-commented profile.toml (what `lore init` scaffolds) is zero-config — yields the default", () => {
    writeFileSync(join(root, ".opum/context", "profile.toml"), '# every line commented\n# name = "x"\n');
    expect(loadProfile({ root }).name).toBe("story-convention");
  });

  test("an empty/commented profile.toml does NOT shadow a populated profile.json", () => {
    // Regression: lore init scaffolds a commented .toml; it must fall through to a real .json,
    // not short-circuit to the default and silently ignore the user's JSON profile.
    writeFileSync(join(root, ".opum/context", "profile.toml"), "# commented out\n");
    writeFileSync(
      join(root, ".opum/context", "profile.json"),
      JSON.stringify({
        profile: { name: "from-json", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "Note" }],
      }),
    );
    const p = loadProfile({ root });
    expect(p.name).toBe("from-json");
    expect([...p.types.keys()]).toEqual(["Note"]);
  });
});

describe("parseProfile — grammar errors throw (exit 6)", () => {
  function parse(doc: Record<string, unknown>): unknown {
    return parseProfile(doc, "test-profile");
  }

  test("a missing profile.name is an error", () => {
    expectValidation(() => parse({ profile: { okf_version: "0.1" }, base: { fields: { type: { required: true } } } }));
  });

  test("a missing profile.okf_version is an error", () => {
    expectValidation(() => parse({ profile: { name: "x" }, base: { fields: { type: { required: true } } } }));
  });

  test("[base.fields].type must be { required = true }", () => {
    const err = expectValidation(() =>
      parse({ profile: { name: "x", okf_version: "0.1" }, base: { fields: { type: {} } } }),
    );
    expect(err.message).toContain("required = true");
  });

  test("a duplicate type name (case-insensitive) is an error", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "Spec" }, { name: "spec" }],
      }),
    );
    expect(err.message).toContain("duplicate type");
  });

  test("an enum on a non-string kind is an error (enum implies kind string)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { status: { kind: "number", enum: ["a", "b"] } } }],
      }),
    );
    expect(err.message).toContain("enum");
  });

  test("an empty enum (`enum = []`) is a parse-time error naming the offending field (LORE-140)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { status: { enum: [] } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.status.enum");
  });

  test("a list field's `items = { enum = [] }` is a parse-time error naming the offending field (LORE-193)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { tags: { kind: "list", items: { enum: [] } } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.tags.items.enum");
  });

  test("an empty enum in `[base.fields]` is refused too — the third site, and the one nothing pinned (LCLI-728)", () => {
    // `assertNonEmptyEnum` has TWO call sites but guards THREE addressable places: `parseFieldSpec`
    // (shared by a type's own `fields` and by `[base.fields]`, told apart only by `where`) and
    // `parseItems`. The type-field place and `items` were pinned above; `[base.fields]` was not. It
    // is the one that matters most, because `effectiveLifecycleStatusEnum` (src/core/profile.ts)
    // reads the BASE `status` spec whenever a type declares no `status` of its own — so an empty
    // `[base.fields] status` is exactly the input that path depends on never seeing, and nothing
    // held the line until now.
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true }, status: { enum: [] } } },
        types: [{ name: "T" }],
      }),
    );
    expect(err.message).toContain("base.fields.status.enum");
    expect(err.message).toContain("must not be empty");
  });

  test("a type name with no slug-able characters is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "---" }],
      }),
    );
  });

  test("a field spec that is not a table is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true }, title: "nope" } },
      }),
    );
  });

  test("`types` that is not an array is an error", () => {
    const err = expectValidation(() =>
      parse({ profile: { name: "x", okf_version: "0.1" }, base: { fields: { type: { required: true } } }, types: {} }),
    );
    expect(err.message).toContain("array of tables");
  });

  test("a types entry that is not a table is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: ["nope"],
      }),
    );
  });

  test("a nested list element kind is rejected (no lists of lists)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { matrix: { kind: "list", items: { kind: "list" } } } }],
      }),
    );
    expect(err.message).toContain("list");
  });

  test("an out-of-range profile.case value is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1", case: "PascalCase" },
        base: { fields: { type: { required: true } } },
      }),
    );
  });

  test("a non-boolean profile.strict_types is an error (LCLI-538)", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1", strict_types: "yes" },
        base: { fields: { type: { required: true } } },
      }),
    );
  });

  test("a non-string sections entry is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", sections: ["ok", 7] }],
      }),
    );
  });

  test("a non-boolean `required` on a field is an error", () => {
    expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true }, f: { required: "yes" } } },
      }),
    );
  });

  test("a non-empty profile that declares no [[types]] is an error (the gate must never silently empty)", () => {
    const err = expectValidation(() =>
      parse({ profile: { name: "x", okf_version: "0.1" }, base: { fields: { type: { required: true } } } }),
    );
    expect(err.message).toContain("at least one [[types]]");
  });

  test("a field named after an Object.prototype member is rejected (prototype-pollution guard)", () => {
    for (const bad of ["__proto__", "constructor", "toString"]) {
      const err = expectValidation(() =>
        parse({
          profile: { name: "x", okf_version: "0.1" },
          base: { fields: { type: { required: true }, [bad]: {} } },
        }),
      );
      expect(err.message).toContain("reserved object key");
    }
  });

  test("a misspelled field-spec attribute (`require` for `required`) is an error, not silent tolerance (LORE-83)", () => {
    // An otherwise-complete, valid profile (a real [[types]] declared) — pre-fix this parsed
    // clean, silently defaulting `owner.required` to `false` instead of erroring on the typo.
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true }, owner: { require: true } } },
        types: [{ name: "T" }],
      }),
    );
    expect(err.message).toContain("base.fields.owner");
    expect(err.message).toContain('"require"');
  });

  test("an unrecognized key in a [[types]] table is an error, not silently ignored (LORE-83)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", sction: ["Oops"] }],
      }),
    );
    expect(err.message).toContain("types[0]");
    expect(err.message).toContain('"sction"');
  });

  test("an unrecognized key in an `items` table is an error, not silently ignored (LORE-83)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { tags: { kind: "list", items: { knd: "string" } } } }],
      }),
    );
    expect(err.message).toContain("items");
    expect(err.message).toContain('"knd"');
  });

  test("a string `default` on an `integer` field is an error naming the field (LORE-242 AC#1)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { count: { kind: "integer", default: "not-a-number" } } }],
      }),
    );
    expect(err.type).toBe("validation");
    expect(err.message).toContain("types[0].fields.count.default");
  });

  test("a string `default` on a `boolean` field is an error naming the field (LORE-242 AC#1)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { flag: { kind: "boolean", default: "yes" } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.flag.default");
  });

  test("a string `default` on a `datetime` field is an error naming the field (LORE-242 AC#1)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { when: { kind: "datetime", default: "not-a-datetime" } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.when.default");
  });

  test("a `default` outside the field's `enum` is an error naming the field (LORE-242 AC#2)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { color: { enum: ["red", "green"], default: "purple" } } }],
      }),
    );
    expect(err.type).toBe("validation");
    expect(err.message).toContain("types[0].fields.color.default");
  });

  test("a list field's `default` is checked against the whole-list shape, not merely 'is it an array' (LORE-242 AC#4)", () => {
    // The list itself is an array (would pass an "is it an array" check), but an element value
    // falls outside the declared `items.enum` — the whole-list shape must still be judged element
    // by element, exactly as a written concept's `labels` value would be at runtime.
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { labels: { kind: "list", items: { enum: ["a", "b"] }, default: ["a", "z"] } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.labels.default");
  });

  test("a non-array `default` on a `list` field is an error naming the field (LORE-242 AC#4)", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", fields: { labels: { kind: "list", default: "a" } } }],
      }),
    );
    expect(err.message).toContain("types[0].fields.labels.default");
  });
});

describe("profile.strict_types — a per-bundle opt-in, off by default (LCLI-538)", () => {
  const doc = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    profile: { name: "x", okf_version: "0.1", ...extra },
    base: { fields: { type: { required: true } } },
    types: [{ name: "ADR" }],
  });

  test("defaults to false when the key is absent", () => {
    const compiled = compileProfile(parseProfile(doc(), "test-profile"));
    expect(compiled.strictTypes).toBe(false);
  });

  test("parses profile.strict_types = true through to the compiled Profile", () => {
    const compiled = compileProfile(parseProfile(doc({ strict_types: true }), "test-profile"));
    expect(compiled.strictTypes).toBe(true);
  });

  test("an explicit profile.strict_types = false is unchanged from the default", () => {
    const compiled = compileProfile(parseProfile(doc({ strict_types: false }), "test-profile"));
    expect(compiled.strictTypes).toBe(false);
  });

  test("profileForBundle preserves strict_types across an okfVersion override", () => {
    const compiled = compileProfile(parseProfile(doc({ okf_version: "0.2", strict_types: true }), "test-profile"));
    const forOlder = profileForBundle(compiled, { okfVersion: "0.1", source: "declared" });
    expect(forOlder.strictTypes).toBe(true);
    expect(forOlder.okfVersion).toBe("0.1");
  });
});

describe("parseProfile — a [[types]].template value is confined to .opum/context/templates/ (LORE-139)", () => {
  function parse(doc: Record<string, unknown>): unknown {
    return parseProfile(doc, "test-profile");
  }

  test("a `..`-traversal template value is rejected at parse time, not read later", () => {
    // Reproduces the task's own live repro shape: a profile type declaring a `template` that
    // climbs out of `.opum/context/templates/` to an arbitrary file elsewhere on disk. Rejected here
    // (profile PARSE time) means `lore new` can never reach `resolveTemplate` with it at all.
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", template: "../../../secret_outside/leak" }],
      }),
    );
    expect(err.message).toContain("types[0].template");
    expect(err.message.toLowerCase()).toContain("escape");
  });

  test("a template value nested under a subdirectory that then traverses out is rejected", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", template: "sub/../../../outside" }],
      }),
    );
    expect(err.message.toLowerCase()).toContain("escape");
  });

  test("an absolute-path template value is rejected", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", template: "/etc/passwd" }],
      }),
    );
    expect(err.message.toLowerCase()).toContain("absolute");
  });

  test("a Windows-style absolute template value is rejected regardless of host platform", () => {
    const err = expectValidation(() =>
      parse({
        profile: { name: "x", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [{ name: "T", template: "C:\\Windows\\System32\\drivers\\etc\\hosts" }],
      }),
    );
    expect(err.message.toLowerCase()).toContain("absolute");
  });

  test("a name merely starting with `..` (not a real `..` segment) is still a legitimate template", () => {
    // Mirrors commands/new.ts's own --template precedent: `..custom` is one path component, not
    // an escape, so it must not be a false positive.
    const profile = compileProfile(
      parseProfile(
        {
          profile: { name: "x", okf_version: "0.1" },
          base: { fields: { type: { required: true } } },
          types: [{ name: "T", template: "..custom" }],
        },
        "test-profile",
      ),
    );
    expect(profile.types.get("T")?.template).toBe("..custom");
  });
});

describe("templateConfinementViolation — the shared guard both new.ts and profile.ts consume (LORE-185)", () => {
  // Direct unit coverage of the pure predicate itself, consolidated out of the two edge-case-
  // divergent implementations `assertTemplateConfined` (here) and `commands/new.ts`'s
  // `assertTemplateNameConfined` used to each carry. `commands/new.ts`'s own describe blocks
  // ("--template is confined to .opum/context/templates/", "--template refuses to read through a
  // symlink") exercise the SAME function through the `--template` flag call path; this block
  // exercises it directly, and through the profile-declared call path above.

  test("a bare name is confined (no violation)", () => {
    expect(templateConfinementViolation("adr")).toBeUndefined();
  });

  test("a `..`-prefixed but non-escaping segment is confined (no false positive)", () => {
    expect(templateConfinementViolation("..custom")).toBeUndefined();
  });

  test("a `..` traversal is an escape violation", () => {
    expect(templateConfinementViolation("../../../secret")).toBe("escape");
  });

  test("a backslash-separated (Windows-style) traversal is an escape violation on every host", () => {
    // The property that used to differ between the two implementations: profile.ts always
    // normalized backslashes to `/` before resolving; new.ts's old `assertTemplateNameConfined`
    // used the host path module and did not, so this input only escaped on an actual win32 run.
    expect(templateConfinementViolation("..\\..\\secret")).toBe("escape");
  });

  test("a POSIX absolute path is an absolute violation", () => {
    expect(templateConfinementViolation("/etc/passwd")).toBe("absolute");
  });

  test("a Windows drive-letter absolute path is an absolute violation regardless of host", () => {
    expect(templateConfinementViolation("C:\\Windows\\System32\\drivers\\etc\\hosts")).toBe("absolute");
  });
});

describe("compileProfile — field kinds generate the right validators", () => {
  const profile = compileProfile(
    parseProfile(
      {
        profile: { name: "kinds", okf_version: "0.1" },
        base: { fields: { type: { required: true } } },
        types: [
          {
            name: "T",
            fields: {
              count: { kind: "number" },
              seq: { kind: "integer" },
              flag: { kind: "boolean" },
              labels: { kind: "list", items: { enum: ["a", "b"] } },
              when: { kind: "datetime" },
              level: { default: "info" },
            },
          },
        ],
      },
      "kinds",
    ),
  );

  test("number / integer / boolean / datetime / enum-list values validate", () => {
    expect(
      validateFrontmatter(
        { type: "T", count: 1.5, seq: 3, flag: true, labels: ["a", "b"], when: "2026-01-01T00:00:00Z" },
        { profile },
      ),
    ).toBe("T");
  });

  test("an integer field rejects a non-integer", () => {
    expectValidation(() => validateFrontmatter({ type: "T", seq: 1.2 }, { profile }));
  });

  test("a boolean field rejects a non-boolean", () => {
    expectValidation(() => validateFrontmatter({ type: "T", flag: "true" }, { profile }));
  });

  test("an enum-list element outside the closed set is rejected", () => {
    expectValidation(() => validateFrontmatter({ type: "T", labels: ["a", "z"] }, { profile }));
  });

  test("an editor-advertised `default` is surfaced in the JSON Schema but never coerced at runtime", () => {
    const json = profile.types.get("T")?.jsonSchema as { properties: Record<string, { default?: unknown }> };
    expect(json.properties.level?.default).toBe("info");
    // Runtime: a concept that omits `level` validates and the value is never stamped.
    expect(validateFrontmatter({ type: "T" }, { profile })).toBe("T");
  });
});

describe("parseFieldSpec — a `default` consistent with kind/enum still loads unchanged (LORE-242 AC#3)", () => {
  function buildProfile(doc: Record<string, unknown>) {
    return compileProfile(parseProfile(doc, "consistent-defaults"));
  }

  test('`{ kind = "integer", default = 3 }` loads and is emitted into the JSON Schema exactly as before', () => {
    const profile = buildProfile({
      profile: { name: "x", okf_version: "0.1" },
      base: { fields: { type: { required: true } } },
      types: [{ name: "T", fields: { count: { kind: "integer", default: 3 } } }],
    });
    const json = profile.types.get("T")?.jsonSchema as { properties: Record<string, { default?: unknown }> };
    expect(json.properties.count?.default).toBe(3);
  });

  test('`{ enum = ["red","green"], default = "red" }` loads and is emitted unchanged', () => {
    const profile = buildProfile({
      profile: { name: "x", okf_version: "0.1" },
      base: { fields: { type: { required: true } } },
      types: [{ name: "T", fields: { color: { enum: ["red", "green"], default: "red" } } }],
    });
    const json = profile.types.get("T")?.jsonSchema as { properties: Record<string, { default?: unknown }> };
    expect(json.properties.color?.default).toBe("red");
  });

  test("a list field's `default` consistent with its `items` shape loads and is emitted unchanged", () => {
    const profile = buildProfile({
      profile: { name: "x", okf_version: "0.1" },
      base: { fields: { type: { required: true } } },
      types: [{ name: "T", fields: { labels: { kind: "list", items: { enum: ["a", "b"] }, default: ["a", "b"] } } }],
    });
    const json = profile.types.get("T")?.jsonSchema as { properties: Record<string, { default?: unknown }> };
    expect(json.properties.labels?.default).toEqual(["a", "b"]);
  });
});

describe("loadProfile — JSON form errors", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lore-profile-json-"));
    mkdirSync(join(root, ".opum/context"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("malformed JSON throws the 'is not valid JSON' diagnostic naming the file, with a syntax hint (LORE-241 AC#2)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), "{ not json");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} is not valid JSON: JSON Parse error: Expected '}'`);
    expect(err.hint).toBe(`fix the JSON syntax in ${PROFILE_JSON_REL_PATH}`);
  });

  test("a JSON array profile is the object-shape error, not a syntax error (LORE-241 AC#1)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), "[1, 2, 3]");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} must be a JSON object`);
    expect(err.hint).toBe(`make ${PROFILE_JSON_REL_PATH} a JSON object`);
  });

  test("a JSON string profile is the object-shape error, not a syntax error (LORE-241 AC#1)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), '"hello"');
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} must be a JSON object`);
    expect(err.hint).toBe(`make ${PROFILE_JSON_REL_PATH} a JSON object`);
  });

  test("a JSON number profile is the object-shape error, not a syntax error (LORE-241 AC#1)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), "42");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} must be a JSON object`);
    expect(err.hint).toBe(`make ${PROFILE_JSON_REL_PATH} a JSON object`);
  });

  test("a JSON boolean profile is the object-shape error, not a syntax error (LORE-241 AC#1)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), "true");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} must be a JSON object`);
    expect(err.hint).toBe(`make ${PROFILE_JSON_REL_PATH} a JSON object`);
  });

  test("a JSON null profile is the object-shape error, not a syntax error (LORE-241 AC#1)", () => {
    writeFileSync(join(root, ".opum/context", "profile.json"), "null");
    const err = expectValidation(() => loadProfile({ root }));
    expect(err.message).toBe(`${PROFILE_JSON_REL_PATH} must be a JSON object`);
    expect(err.hint).toBe(`make ${PROFILE_JSON_REL_PATH} a JSON object`);
  });
});

describe("generated validators — the profile drives validateFrontmatter", () => {
  // A profile exercising required, enum, list, datetime, and a base-field override.
  const profile = compileProfile(
    parseProfile(
      {
        profile: { name: "test", okf_version: "0.1" },
        base: { fields: { type: { required: true }, title: {}, summary: {} } },
        types: [
          {
            name: "FRD",
            // Override-by-redeclare: promote a base-shaped field to required (FRD/Spec pattern).
            fields: {
              feature: { required: true },
              priority: { enum: ["low", "high"] },
              owners: { kind: "list" },
              due: { kind: "datetime" },
            },
            sections: ["Requirements"],
          },
        ],
      },
      "test-profile",
    ),
  );

  test("a required custom field is enforced (throws when absent)", () => {
    const err = expectValidation(() => validateFrontmatter({ type: "FRD" }, { profile }));
    expect(err.message).toContain("feature");
  });

  test("a valid FRD with all fields passes", () => {
    expect(
      validateFrontmatter(
        { type: "FRD", feature: "checkout", priority: "high", owners: ["a", "b"], due: "2026-06-25T00:00:00Z" },
        { profile },
      ),
    ).toBe("FRD");
  });

  test("an enum value outside the closed set throws", () => {
    const err = expectValidation(() =>
      validateFrontmatter({ type: "FRD", feature: "x", priority: "urgent" }, { profile }),
    );
    expect(err.message).toContain("priority");
  });

  test("a list field given a scalar throws", () => {
    expectValidation(() => validateFrontmatter({ type: "FRD", feature: "x", owners: "solo" }, { profile }));
  });

  test("a non-ISO datetime throws", () => {
    expectValidation(() => validateFrontmatter({ type: "FRD", feature: "x", due: "tomorrow" }, { profile }));
  });

  test("an unknown type under a custom profile warns, never throws (OKF tolerance)", () => {
    expect(() => validateFrontmatter({ type: "Glossary" }, { profile })).not.toThrow();
  });

  test("the reserved coupling fields accept both a string and a list on a custom type", () => {
    expect(() => validateFrontmatter({ type: "FRD", feature: "x", supersedes: "old/frd" }, { profile })).not.toThrow();
    expect(() =>
      validateFrontmatter({ type: "FRD", feature: "x", superseded_by: ["a/b", "c/d"] }, { profile }),
    ).not.toThrow();
  });

  test("the summary length heuristic stays a lore built-in, not declared in the profile", () => {
    // ADR-0006 §5: an over-long summary still warns even though no profile field expresses it.
    const profileWithSummary = compileProfile(
      parseProfile(
        {
          profile: { name: "t", okf_version: "0.1" },
          base: { fields: { type: { required: true }, summary: {} } },
          types: [{ name: "Note" }],
        },
        "p",
      ),
    );
    const warnings = new WarningCollector();
    validateFrontmatter({ type: "Note", summary: "x".repeat(250) }, { profile: profileWithSummary, warnings });
    expect(warnings.list().some((w) => w.includes("250 chars"))).toBe(true);
  });
});

describe("AC#8 — reconciles ECK's 17-type SDD profile with zero consumer edits", () => {
  // The 17 Title-Case types ECK re-stamps when adopting lore (ECK-ALIGNMENT.md D1). lore bundles
  // NO consumer profile; this fixture stands in for the profile ECK ships in its own repo, proving
  // the declarative grammar expresses the whole vocabulary without a code change on either side.
  const ECK_TYPES = [
    "ADR",
    "PRD",
    "FRD",
    "Spec",
    "Design",
    "Discovery",
    "Research",
    "Risk",
    "QA Plan",
    "Tasks",
    "Review",
    "Guide",
    "Reference",
    "Overview",
    "Template",
    "Bug",
    "Policy",
  ];

  const eckProfile = compileProfile(
    parseProfile(
      {
        profile: { name: "eck-sdd", okf_version: "0.1", case: "Title", resource_base: "https://docs.example.com/" },
        base: {
          fields: {
            type: { required: true },
            title: {},
            description: {},
            tags: { kind: "list" },
            summary: {},
            timestamp: { kind: "datetime" },
          },
        },
        types: ECK_TYPES.map((name) => ({
          name,
          // A representative per-type shape: FRD/Spec promote a required `feature`, QA Plan carries
          // an enum'd status — enough to exercise required/enum/sections across the vocabulary.
          fields:
            name === "FRD" || name === "Spec"
              ? { feature: { required: true } }
              : name === "QA Plan"
                ? { coverage: { enum: ["partial", "full"] } }
                : {},
          sections: name === "ADR" ? ["Status", "Context", "Decision", "Consequences"] : [],
        })),
      },
      "eck-profile",
    ),
  );

  test("all 17 types compile and are present", () => {
    expect(eckProfile.types.size).toBe(17);
    for (const name of ECK_TYPES) {
      expect(eckProfile.types.has(name)).toBe(true);
    }
  });

  test("'QA Plan' produces a valid lower-kebab slug + schema filename (no invalid path/URI, AC#7)", () => {
    expect(eckProfile.types.get("QA Plan")?.slug).toBe("qa-plan");
  });

  test("resource_base from the profile is exposed (drives LORE-47 stamping)", () => {
    expect(eckProfile.resourceBase).toBe("https://docs.example.com/");
  });

  test("a sample concept of every ECK type validates against the generated validators", () => {
    for (const name of ECK_TYPES) {
      const fm: Record<string, unknown> = { type: name, title: `A ${name}`, summary: "One line." };
      if (name === "FRD" || name === "Spec") {
        fm.feature = "checkout";
      }
      if (name === "QA Plan") {
        fm.coverage = "full";
      }
      expect(validateFrontmatter(fm, { profile: eckProfile })).toBe(name);
    }
  });

  test("every ECK type's generated JSON Schema requires `type` and stays open (OKF tolerance)", () => {
    for (const type of eckProfile.types.values()) {
      // `type` is always required (the OKF floor); a declared-required field (FRD/Spec `feature`)
      // is additionally required, which is the intended editor behavior. The schema stays open.
      expect(type.jsonSchema.required).toContain("type");
      expect(type.jsonSchema.additionalProperties).toEqual({});
    }
  });
});

// ── DEC-192 (6): the ADR type's `superseded_status` profile key (LCLI-723) ──────

describe("parseProfile — superseded_status is validated against the type's effective status enum (DEC-192 (6))", () => {
  /** A one-type profile whose `status` enum is declared in `[base.fields]`. */
  function baseDoc(supersededStatus?: unknown, statusEnum?: unknown): Record<string, unknown> {
    return {
      profile: { name: "x", okf_version: "0.1" },
      base: {
        fields: {
          type: { required: true },
          ...(statusEnum === undefined ? {} : { status: { enum: statusEnum } }),
        },
      },
      types: [supersededStatus === undefined ? { name: "ADR" } : { name: "ADR", superseded_status: supersededStatus }],
    };
  }

  test("a declared value inside the enum is accepted and compiled onto the type", () => {
    const compiled = compileProfile(parseProfile(baseDoc("approved", ["draft", "approved"]), "t"));
    expect(compiled.types.get("ADR")?.supersededStatus).toBe("approved");
    expect(compiled.types.get("ADR")?.lifecycleStatusEnum).toEqual(["draft", "approved"]);
  });

  test("a value OUTSIDE the enum refuses AT LOAD, by name, quoting the enum", () => {
    // The whole point of the key: `lore supersede` writes this value into a document's `status`.
    // A profile that could load with an out-of-enum value would have the tool write a file its own
    // `lore check` then rejects, so the refusal has to happen before any document is touched.
    const err = expectValidation(() => parseProfile(baseDoc("stable", ["draft", "approved"]), "t"));
    expect(err.message).toContain("superseded_status");
    expect(err.message).toContain('"stable"');
    expect(err.message).toContain('"draft", "approved"');
  });

  test('an empty value is refused — an enum may legally contain "", so membership alone would pass it', () => {
    const err = expectValidation(() => parseProfile(baseDoc("", ["draft", "approved", ""]), "t"));
    expect(err.message).toContain("superseded_status");
  });

  test("a type with NO status enum of its own falls back to the built-in triple", () => {
    // no [base.fields].status enum -> effective enum is draft/stable/deprecated, so `approved` is
    // out of it and `deprecated` is a legal (if redundant) declaration.
    const compiled = compileProfile(parseProfile(baseDoc("deprecated"), "t"));
    expect(compiled.types.get("ADR")?.supersededStatus).toBe("deprecated");
    expectValidation(() => parseProfile(baseDoc("approved"), "t"));
  });

  test("a type's OWN `status` enum wins over the base one — the same merge compileProfile performs", () => {
    const doc = baseDoc(undefined, ["draft", "approved"]);
    (doc.types as Record<string, unknown>[])[0] = {
      name: "ADR",
      fields: { status: { enum: ["draft", "retired"] } },
      superseded_status: "retired",
    };
    const compiled = compileProfile(parseProfile(doc, "t"));
    expect(compiled.types.get("ADR")?.supersededStatus).toBe("retired");
    expect(compiled.types.get("ADR")?.lifecycleStatusEnum).toEqual(["draft", "retired"]);
    // ...and the BASE enum's `approved` is not in the type's own enum, so it is refused.
    (doc.types as Record<string, unknown>[])[0] = {
      name: "ADR",
      fields: { status: { enum: ["draft", "retired"] } },
      superseded_status: "approved",
    };
    expectValidation(() => parseProfile(doc, "t"));
  });

  test("it is NOT a document field: it never reaches the type's declared fields or emitted schema", () => {
    const compiled = compileProfile(parseProfile(baseDoc("approved", ["draft", "approved"]), "t"));
    const adr = compiled.types.get("ADR");
    expect(adr?.declaredFields.has("superseded_status")).toBe(false);
    expect((adr?.jsonSchema.properties as Record<string, unknown> | undefined)?.superseded_status).toBeUndefined();
  });
});

describe("readProfileInventory (OCTX-833)", () => {
  test("fingerprints the profile in the ACTIVE data directory, never a legacy literal", () => {
    const roots: string[] = [];
    const fixture = (layout: "new" | "legacy"): string => {
      const root = mkdtempSync(join(tmpdir(), "lore-profile-inventory-"));
      roots.push(root);
      const dir = layout === "new" ? join(root, ".opum", "context") : join(root, ".lore");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "profile.toml"), "# active profile bytes\n");
      return root;
    };
    try {
      expect(readProfileInventory(fixture("new"))).toEqual([
        { path: ".opum/context/profile.toml", bytes: "# active profile bytes\n" },
      ]);
      // The control: a legacy-only repository keeps the legacy identity, so the assertion above
      // is about the resolver picking the active directory, not about a hard-coded new path.
      expect(readProfileInventory(fixture("legacy"))).toEqual([
        { path: ".lore/profile.toml", bytes: "# active profile bytes\n" },
      ]);
    } finally {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    }
  });
});
