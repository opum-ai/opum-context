import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli";
import { runSupersede, type SupersedeReport } from "../src/commands/supersede";
import { loadBundle } from "../src/core/bundle";
import { parseConcept, serializeConcept } from "../src/core/concept";
import type { BundleState } from "../src/core/okf-version";
import { defaultProfile, loadProfile, profileForBundle } from "../src/core/profile";
import { EXIT_CODES, EXIT_OK, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const LEGACY_BUNDLE_STATE: BundleState = { okfVersion: "0.1", source: "legacy-missing" };
const LEGACY_PROFILE = profileForBundle(defaultProfile(), LEGACY_BUNDLE_STATE);

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-supersede-"));
  mkdirSync(join(root, "docs"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write a bundle file under `docs/` (path relative to `docs/`). */
function writeDoc(rel: string, contents: string): void {
  const abs = join(root, "docs", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
}

/** Read a bundle file under `docs/`. */
function readDoc(rel: string): string {
  return readFileSync(join(root, "docs", rel), "utf8");
}

/** Parse bytes emitted for an unstamped bundle under the legacy OKF 0.1 contract. */
function parseLegacyDoc(rel: string) {
  return parseConcept(rel, readDoc(rel), { bundleState: LEGACY_BUNDLE_STATE });
}

/** Run `supersede` in JSON mode and return the parsed `data` payload, the exit code, and any stderr text. */
function supersedeCmd(args: string[]): { code: number; report: SupersedeReport; stderr: string } {
  const stdout = capture();
  const stderr = capture();
  const code = runSupersede({ root, output: JSON_CTX, args, stdout, stderr });
  const envelope = JSON.parse(stdout.text()) as { kind: string; data: SupersedeReport };
  expect(envelope.kind).toBe("supersede.result");
  return { code, report: envelope.data, stderr: stderr.text() };
}

/**
 * Write `.opum/context/profile.toml` declaring a custom `status` enum for every type, with an optional
 * `superseded_status` on the ADR type (DEC-192 (4)/(6), LCLI-723).
 */
function writeProfile(statusEnum: readonly string[], supersededStatus?: string): void {
  mkdirSync(join(root, ".opum/context"), { recursive: true });
  writeFileSync(
    join(root, ".opum/context/profile.toml"),
    [
      "[profile]",
      'name = "custom"',
      'okf_version = "0.1"',
      "[base.fields]",
      "type = { required = true }",
      `status = { enum = [${statusEnum.map((v) => `"${v}"`).join(", ")}] }`,
      "[[types]]",
      'name = "ADR"',
      ...(supersededStatus === undefined ? [] : [`superseded_status = "${supersededStatus}"`]),
    ].join("\n"),
  );
}

/** Run `supersede` expecting a thrown {@link LoreError}, returned for assertions. */
function expectError(args: string[]): LoreError {
  try {
    runSupersede({ root, output: JSON_CTX, args, stdout: capture(), stderr: capture() });
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    return err as LoreError;
  }
  throw new Error("expected a LoreError, but runSupersede returned");
}

// ── AC#1: supersession frontmatter is wired both ways and round-trips byte-stably ──

describe("lore supersede — frontmatter wiring (AC#1)", () => {
  test("wires status/superseded_by on the old concept and supersedes on the new", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\ntitle: Old decision\n---\nThe old decision.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\ntitle: New decision\n---\nThe new decision.\n");

    const { code, report } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);
    expect(report.old).toBe("docs/adr/0007-old.md");
    expect(report.new).toBe("docs/adr/0012-new.md");

    const old = parseLegacyDoc("adr/0007-old.md");
    expect(old.frontmatter.status).toBe("deprecated");
    expect(old.frontmatter.superseded_by).toBe("adr/0012-new");
    const fresh = parseLegacyDoc("adr/0012-new.md");
    expect(fresh.frontmatter.supersedes).toBe("adr/0007-old");
  });

  test("preserves the old file (no move, no delete) — it is history", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(existsSync(join(root, "docs/adr/0007-old.md"))).toBe(true);
  });

  test("the body is preserved verbatim; only frontmatter changes", () => {
    const body = "# Old decision\n\nA *careful*  paragraph with  double  spaces.\n\n- one\n- two\n";
    writeDoc("adr/0007-old.md", `---\ntype: ADR\ntitle: Old\n---\n${body}`);
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(readDoc("adr/0007-old.md").endsWith(body)).toBe(true);
  });

  test("the wired bytes are a serialization fixpoint (byte-stable round-trip)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\ntitle: Old\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\ntitle: New\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    for (const rel of ["adr/0007-old.md", "adr/0012-new.md"]) {
      const bytes = readDoc(rel);
      expect(
        serializeConcept(parseConcept(rel, bytes, { bundleState: LEGACY_BUNDLE_STATE }), { profile: LEGACY_PROFILE }),
      ).toBe(bytes);
    }
  });
});

describe("lore supersede — keeps the in-fence yaml-language-server modeline (LCLI-601)", () => {
  const ADR_MODELINE = "# yaml-language-server: $schema=../../.opum/context/schemas/adr.schema.json";
  const STORY_MODELINE = "# yaml-language-server: $schema=../../.opum/context/schemas/story.schema.json";

  test("both principals and a --rewrite-links inbound file keep their modeline as line 2", () => {
    writeDoc("adr/0007-old.md", `---\n${ADR_MODELINE}\ntype: ADR\ntitle: Old\n---\nOld.\n`);
    writeDoc("adr/0012-new.md", `---\n${ADR_MODELINE}\ntype: ADR\ntitle: New\n---\nNew.\n`);
    writeDoc("stories/use.md", `---\n${STORY_MODELINE}\ntype: Story\n---\nPer [it](../adr/0007-old.md).\n`);

    const { code, report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(code).toBe(EXIT_OK);
    // All three were actually rewritten, so the assertions below are about re-serialized bytes.
    expect(report.files.map((f) => f.path).sort()).toEqual([
      "docs/adr/0007-old.md",
      "docs/adr/0012-new.md",
      "docs/stories/use.md",
    ]);
    expect(parseLegacyDoc("adr/0007-old.md").frontmatter.superseded_by).toBe("adr/0012-new");
    expect(readDoc("stories/use.md")).toContain("[it](../adr/0012-new.md)");
    for (const [rel, modeline] of [
      ["adr/0007-old.md", ADR_MODELINE],
      ["adr/0012-new.md", ADR_MODELINE],
      ["stories/use.md", STORY_MODELINE],
    ] as const) {
      const lines = readDoc(rel).split("\n");
      expect(lines.slice(0, 2)).toEqual(["---", modeline]);
      expect(lines.filter((l) => l === modeline)).toHaveLength(1);
    }
  });
});

// ── supersedes append semantics ────────────────────────────────────────────────

describe("lore supersede — supersedes append (don't clobber)", () => {
  test("appends to an existing scalar supersedes, normalizing to a list", () => {
    writeDoc("adr/0001-a.md", "---\ntype: ADR\n---\nA.\n");
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nsupersedes: adr/0001-a\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    const fresh = parseLegacyDoc("adr/0012-new.md");
    expect(fresh.frontmatter.supersedes).toEqual(["adr/0001-a", "adr/0007-old"]);
  });

  test("appends to an existing list supersedes, preserving prior entries", () => {
    writeDoc("adr/0001-a.md", "---\ntype: ADR\n---\nA.\n");
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nsupersedes:\n  - adr/0001-a\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    const fresh = parseLegacyDoc("adr/0012-new.md");
    expect(fresh.frontmatter.supersedes).toEqual(["adr/0001-a", "adr/0007-old"]);
  });

  test("does not duplicate an old id already referenced in path form, and does not rewrite the new doc", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    // a path-form ref that already resolves to adr/0007-old — must not be duplicated as a bare id
    const newBytes = "---\ntype: ADR\nsupersedes:\n  - 0007-old.md\n---\nNew.\n";
    writeDoc("adr/0012-new.md", newBytes);
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    // wireNew is a no-op, so the new doc is neither rewritten nor counted — only the old doc changed.
    expect(readDoc("adr/0012-new.md")).toBe(newBytes); // byte-identical, not even re-canonicalized
    expect(report.files.map((f) => f.path)).toEqual(["docs/adr/0007-old.md"]);
    expect(report.filesChanged).toBe(1);
  });

  test("does not duplicate an old id already referenced bare, even when a mirroring directory shadows it (LORE-184)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n"); // the true target
    // A shadow sitting exactly at the dir-joined path a path-first resolver would (wrongly)
    // compute for the bare ref "adr/0007-old" authored from "adr/" itself.
    writeDoc("adr/adr/0007-old.md", "---\ntype: ADR\n---\nShadow at the dir-joined path.\n");
    // the new doc already references the old one in the canonical bare-id form
    const newBytes = "---\ntype: ADR\nsupersedes: adr/0007-old\n---\nNew.\n";
    writeDoc("adr/0012-new.md", newBytes);
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    // The bare ref already names the true old concept — wireNew must recognize that (not the
    // shadow) and treat this as a no-op, not append a duplicate "adr/0007-old" entry.
    expect(readDoc("adr/0012-new.md")).toBe(newBytes); // byte-identical, not even re-canonicalized
    expect(report.files.map((f) => f.path)).toEqual(["docs/adr/0007-old.md"]);
    expect(report.filesChanged).toBe(1);
  });
});

// ── AC#2: --rewrite-links repoints inbound references to the successor ─────────────

describe("lore supersede — --rewrite-links (AC#2)", () => {
  test("repoints a third-party inbound body link to the successor", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/use.md", "---\ntype: Story\n---\nPer [the decision](../adr/0007-old.md).\n");
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(report.rewroteLinks).toBe(true);
    expect(readDoc("stories/use.md")).toContain("[the decision](../adr/0012-new.md)");
  });

  test("without --rewrite-links, inbound links are left pointing at the old concept", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/use.md", "---\ntype: Story\n---\nPer [the decision](../adr/0007-old.md).\n");
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(report.rewroteLinks).toBe(false);
    expect(readDoc("stories/use.md")).toContain("[the decision](../adr/0007-old.md)"); // untouched
    expect(report.files.map((f) => f.path)).not.toContain("docs/stories/use.md");
  });

  test("--rewrite-links refuses to commit when an unreadable nested directory left the bundle graph incomplete (LORE-82)", () => {
    // A concept inside `locked/` links to the old concept — rewriteInbound can never see that
    // inbound link once `locked/` is unreadable, so committing --rewrite-links would silently
    // leave it stale/broken while still reporting success.
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("locked/linker.md", "---\ntype: Story\n---\nPer [the decision](../adr/0007-old.md).\n");
    const locked = join(root, "docs", "locked");
    try {
      chmodSync(locked, 0o000);
    } catch {
      return; // chmod unavailable in this environment — skip
    }
    try {
      if (loadBundle(join(root, "docs")).concepts.has("locked/linker")) {
        return; // running as root ignores permissions — the refusal this test targets never applies
      }
      const err = expectError(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
      expect(err.type).toBe("validation");
      expect(err.message).toContain("incomplete");
      // No partial write: the old concept was never wired to deprecated (only committed after the check).
      expect(readDoc("adr/0007-old.md")).not.toContain("status: deprecated");
    } finally {
      chmodSync(locked, 0o755); // restore so afterEach cleanup can remove it
    }
  });

  test("does NOT self-redirect the successor's own link to its predecessor (the overlap)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    // the new doc legitimately references the old one it supersedes — must stay pointing at old
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nSupersedes [the prior](0007-old.md).\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(readDoc("adr/0012-new.md")).toContain("[the prior](0007-old.md)"); // not redirected to itself
  });

  test("does NOT redirect the old (preserved) doc's own self-link", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nSee [myself](0007-old.md).\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(readDoc("adr/0007-old.md")).toContain("[myself](0007-old.md)"); // preserved history
  });

  test("does NOT repoint an inbound frontmatter ref — the old file is preserved, so the ref is valid", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    // a Story that specs the old reference: it still validly specs it (old exists) — leave it alone
    const useBytes = "---\ntype: Story\nspecs:\n  - ../adr/0007-old.md\n---\nText.\n";
    writeDoc("stories/use.md", useBytes);
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(readDoc("stories/use.md")).toBe(useBytes); // untouched
    expect(report.files.map((f) => f.path)).not.toContain("docs/stories/use.md");
  });

  test("does NOT fabricate history: a third party's `superseded_by`/`supersedes` ref to old is preserved", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    // adr/0003-ancient was historically superseded BY adr/0007-old (which still exists on disk)
    const ancientBytes = "---\ntype: ADR\nstatus: deprecated\nsuperseded_by: adr/0007-old\n---\nAncient.\n";
    writeDoc("adr/0003-ancient.md", ancientBytes);
    // adr/0099-z supersedes adr/0007-old
    const zBytes = "---\ntype: ADR\nsupersedes: adr/0007-old\n---\nZ.\n";
    writeDoc("adr/0099-z.md", zBytes);
    supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(readDoc("adr/0003-ancient.md")).toBe(ancientBytes); // historical superseded_by NOT repointed
    expect(readDoc("adr/0099-z.md")).toBe(zBytes); // historical supersedes NOT repointed
  });

  test("does NOT rewrite a machine-owned index.md hub that links to the old concept", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    // a root index that is itself a concept (carries okf_version) and links to old in its body
    const rootIndex = '---\ntype: Reference\nokf_version: "0.1"\n---\nSee [old](adr/0007-old.md).\n';
    writeDoc("index.md", rootIndex);
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(readDoc("index.md")).toBe(rootIndex); // the hub is excluded — listings are unchanged
    expect(report.files.map((f) => f.path)).not.toContain("docs/index.md");
  });
});

// ── link text still names the old id (LORE-262) ─────────────────────────────────

describe("lore supersede — link text still names the old id (LORE-262)", () => {
  test("--rewrite-links retargets AND warns on stderr when the inbound link's text still names the old id", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc(
      "stories/discuss.md",
      "---\ntype: Story\n---\nWe replaced [ADR-0007](../adr/0007-old.md) because of a flaw.\n",
    );
    const { report, stderr } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(report.rewroteLinks).toBe(true);
    // Still retargeted exactly as before — the warning is advisory, not a behavior change (AC#2).
    expect(readDoc("stories/discuss.md")).toContain("[ADR-0007](../adr/0012-new.md)");
    expect(stderr).toContain('warning: link text "ADR-0007"');
    expect(stderr).toContain("docs/stories/discuss.md");
    expect(stderr).toContain("adr/0007-old");
    expect(stderr).toContain("adr/0012-new");
  });

  test("an ordinary inbound link's text produces no warning", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/use.md", "---\ntype: Story\n---\nPer [the decision](../adr/0007-old.md).\n");
    const { stderr } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(stderr).not.toContain("link text");
  });

  test("without --rewrite-links, no warning is emitted (nothing was retargeted)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/discuss.md", "---\ntype: Story\n---\n[ADR-0007](../adr/0007-old.md) was replaced.\n");
    const { stderr } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(stderr).not.toContain("link text");
  });
});

// ── --dry-run ──────────────────────────────────────────────────────────────────

describe("lore supersede — --dry-run", () => {
  test("reports the plan but writes nothing", () => {
    const oldBytes = "---\ntype: ADR\n---\nOld.\n";
    const newBytes = "---\ntype: ADR\n---\nNew.\n";
    const useBytes = "---\ntype: Story\n---\nPer [it](../adr/0007-old.md).\n";
    writeDoc("adr/0007-old.md", oldBytes);
    writeDoc("adr/0012-new.md", newBytes);
    writeDoc("stories/use.md", useBytes);
    const { report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links", "--dry-run"]);
    expect(report.dryRun).toBe(true);
    expect(report.filesChanged).toBeGreaterThan(0);
    expect(readDoc("adr/0007-old.md")).toBe(oldBytes); // not wired
    expect(readDoc("adr/0012-new.md")).toBe(newBytes); // not wired
    expect(readDoc("stories/use.md")).toBe(useBytes); // not repointed
  });
});

// ── errors and arg parsing ────────────────────────────────────────────────────

describe("lore supersede — errors and arg parsing", () => {
  test("a missing successor id is a usage error", () => {
    expect(expectError(["only-old"]).type).toBe("usage");
  });

  test("a third positional is a usage error", () => {
    expect(expectError(["a", "b", "c"]).type).toBe("usage");
  });

  test("an unknown flag is a usage error", () => {
    expect(expectError(["a", "b", "--bogus"]).type).toBe("usage");
  });

  test("a single-dash unknown flag is a usage error", () => {
    expect(expectError(["a", "b", "-x"]).type).toBe("usage");
  });

  test("superseding a concept by itself is a usage error", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    expect(expectError(["adr/0007-old", "adr/0007-old.md"]).type).toBe("usage"); // .md stripped → same id
  });

  test("an absent old id is not_found (exit 3)", () => {
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const err = expectError(["adr/ghost", "adr/0012-new"]);
    expect(err.type).toBe("not_found");
  });

  test("an absent new id is not_found (exit 3) — the engine's move:false skips this check", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    const err = expectError(["adr/0007-old", "adr/ghost"]);
    expect(err.type).toBe("not_found");
  });

  test("superseding an already-superseded concept is a conflict (exit 5)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: deprecated\nsuperseded_by: adr/0012-new\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    expect(expectError(["adr/0007-old", "adr/0012-new"]).type).toBe("conflict");
  });

  test("re-superseding by the same successor is an idempotent conflict (exit 5)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: deprecated\nsuperseded_by: adr/0012-new\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    expect(expectError(["adr/0007-old", "adr/0012-new"]).type).toBe("conflict");
  });

  test("a legacy ADR carrying `status: superseded` is invalid, so supersede exits 6 (DEC-192)", () => {
    // The marker `lore supersede` used to write on a 0.1 bundle was never a valid lifecycle value, so
    // the document cannot load and validation (exit 6) answers BEFORE the already-superseded guard.
    // The remedy is the CHANGELOG's one-line fix: status: superseded -> status: deprecated.
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: superseded\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const err = expectError(["adr/0007-old", "adr/0012-new"]);
    expect(err.type).toBe("validation");
    expect(err.message).toContain("superseded");
  });

  test("a 0.1 NON-ADR carrying the legacy `superseded` marker is refused (conflict, exit 5)", () => {
    // Under the carve-out a 0.1 Story keeps `status` as its task-rollup key, so this document LOADS
    // even though `superseded` is not a lifecycle value. Without the guard arm, supersede would
    // clobber its rollup status to `deprecated` (LCLI-669 review F4).
    writeDoc("stories/legacy.md", "---\ntype: Story\nstatus: superseded\n---\nLegacy.\n");
    writeDoc("stories/successor.md", "---\ntype: Story\n---\nNew.\n");
    expect(expectError(["stories/legacy", "stories/successor"]).type).toBe("conflict");
  });

  test("an existing `superseded_by` (any status) blocks the supersede — it is never clobbered (exit 5)", () => {
    // the old doc already records adr/0042-x as its successor; superseding would silently overwrite it
    const oldBytes = "---\ntype: ADR\nstatus: deprecated\nsuperseded_by: adr/0042-x\n---\nOld.\n";
    writeDoc("adr/0007-old.md", oldBytes);
    writeDoc("adr/0042-x.md", "---\ntype: ADR\n---\nX.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    expect(expectError(["adr/0007-old", "adr/0012-new"]).type).toBe("conflict");
    expect(readDoc("adr/0007-old.md")).toBe(oldBytes); // recorded successor preserved, not lost
  });

  test("a reserved hub name (index/log) is rejected as either principal (usage)", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    expect(expectError(["adr/0007-old", "index"]).type).toBe("usage");
    expect(expectError(["adr/0007-old", "log"]).type).toBe("usage");
    expect(expectError(["index", "adr/0012-new"]).type).toBe("usage");
  });

  test("accepts a -- options terminator before the ids", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const { code } = supersedeCmd(["--", "adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);
    expect(parseLegacyDoc("adr/0007-old.md").frontmatter.status).toBe("deprecated");
  });
});

// ── active-profile validation on write ─────────────────────────────────────────

describe("lore supersede — active profile", () => {
  test("OKF 0.2 deprecates the old concept without using task-progress status", () => {
    writeDoc("index.md", '---\ntype: Reference\nokf_version: "0.2"\n---\n# Documentation\n');
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: stable\nlore_task_status: done\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nstatus: stable\n---\nNew.\n");

    const { code } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);

    const state: BundleState = { okfVersion: "0.2", source: "declared" };
    const old = parseConcept("adr/0007-old.md", readDoc("adr/0007-old.md"), { bundleState: state });
    expect(old.frontmatter.status).toBe("deprecated");
    expect(old.frontmatter.lore_task_status).toBe("done");
    expect(old.frontmatter.superseded_by).toBe("adr/0012-new");
  });

  test("refuses BY NAME when the effective enum has no `deprecated` and the type declares no `superseded_status`", () => {
    // DEC-192 (4)/(6), LCLI-723. This is the test that used to pass for the WRONG reason: with the
    // built-in enum still running at load, `status: approved` was rejected by the LOAD check before
    // supersede's write-time validation was ever reached, so it proved nothing about this command.
    // Under the precedence ruling the two documents LOAD (asserted below, as a positive control in
    // the same invocation), and the refusal comes from supersede itself.
    writeProfile(["draft", "approved"]);
    const oldBytes = "---\ntype: ADR\nstatus: approved\n---\nOld.\n";
    writeDoc("adr/0007-old.md", oldBytes);
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nstatus: approved\n---\nNew.\n");

    // Positive control: the bundle loads with both concepts intact. Before LCLI-723 this threw
    // "invalid OKF lifecycle status" and the assertions below never ran.
    const graph = loadBundle(join(root, "docs"), { profile: loadProfile({ root }) });
    expect([...graph.concepts.keys()].sort()).toEqual(["adr/0007-old", "adr/0012-new"]);

    const err = expectError(["adr/0007-old", "adr/0012-new"]);
    expect(err.type).toBe("validation");
    expect(err.message).toContain("superseded_status"); // names the key to set
    expect(err.message).toContain('"draft", "approved"'); // quotes the enum
    expect(err.message).not.toContain("invalid OKF lifecycle status"); // NOT the load check
    expect(readDoc("adr/0007-old.md")).toBe(oldBytes); // failed before writing — nothing stamped
  });

  test("writes the type's `superseded_status` when the effective enum has no `deprecated` (DEC-192 (6))", () => {
    writeProfile(["draft", "approved"], "approved");
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: approved\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nstatus: approved\n---\nNew.\n");

    const { code } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);
    const bytes = readDoc("adr/0007-old.md");
    expect(bytes).toContain("status: approved"); // the profile's superseded value, not "deprecated"
    expect(bytes).not.toContain("deprecated");
    expect(bytes).toContain("superseded_by: adr/0012-new");
    expect(readDoc("adr/0012-new.md")).toContain("supersedes: adr/0007-old");
  });

  test("`deprecated` WINS over a declared `superseded_status` when the enum contains it", () => {
    // The precedence DEC-192 (4) fixes: the key only decides where the built-in value is absent.
    writeProfile(["draft", "approved", "deprecated"], "approved");
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: approved\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\nstatus: approved\n---\nNew.\n");

    const { code } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);
    expect(readDoc("adr/0007-old.md")).toContain("status: deprecated");
  });

  test("the default profile is unchanged: it still writes `deprecated`", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: stable\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const { code } = supersedeCmd(["adr/0007-old", "adr/0012-new"]);
    expect(code).toBe(EXIT_OK);
    expect(parseLegacyDoc("adr/0007-old.md").frontmatter.status).toBe("deprecated");
  });

  // ── DEC-192 (7): `superseded_status` is valid on ANY type (LCLI-729 (d)) ──────
  //
  // DEC-192 (7) RATIFIED `superseded_status` as built: valid on ANY type, and validated against
  // THAT type's own effective enum. Every proof shipped with LCLI-723 was ADR-only (`[draft,
  // approved]` on an `ADR` type), so the "any type" half of the ruling was UNPROVEN. A `Story` is a
  // NON-ADR type and the natural one: closing a `status` enum with no `deprecated` is exactly the
  // shape the key exists for, and it is not an ADR. Three arms below — load, write, refuse — with
  // the mutation control recorded on the task.
  describe("superseded_status on a non-ADR type (DEC-192 (7), LCLI-729 (d))", () => {
    /**
     * A profile declaring ONLY a `Story` type whose own `status` enum is `["open", "shipped"]` — no
     * `deprecated` in it, which is what makes the key reachable rather than redundant.
     */
    function writeStoryProfile(supersededStatus: string): void {
      mkdirSync(join(root, ".opum/context"), { recursive: true });
      writeFileSync(
        join(root, ".opum/context/profile.toml"),
        [
          "[profile]",
          'name = "story-supersede"',
          'okf_version = "0.1"',
          "[base.fields]",
          "type = { required = true }",
          "[[types]]",
          'name = "Story"',
          'fields = { status = { enum = ["open", "shipped"] } }',
          `superseded_status = "${supersededStatus}"`,
        ].join("\n"),
      );
    }

    function writeStoryDocs(): void {
      writeDoc("stories/0007-old.md", "---\ntype: Story\nstatus: open\n---\nOld.\n");
      writeDoc("stories/0012-new.md", "---\ntype: Story\nstatus: open\n---\nNew.\n");
    }

    test("(i) the profile LOADS with the value, and the Story concept loads too", () => {
      writeStoryProfile("shipped");
      writeStoryDocs();
      const profile = loadProfile({ root });
      expect(profile.types.get("Story")?.supersededStatus).toBe("shipped");
      // The bundle loads as well, so arm (i) is proved through the consumer and not only the parser.
      const graph = loadBundle(join(root, "docs"), { profile });
      expect([...graph.concepts.keys()].sort()).toEqual(["stories/0007-old", "stories/0012-new"]);
    });

    test("(ii) `lore supersede` WRITES the declared value on a Story", () => {
      writeStoryProfile("shipped");
      writeStoryDocs();
      const { code } = supersedeCmd(["stories/0007-old", "stories/0012-new"]);
      expect(code).toBe(EXIT_OK);
      const bytes = readDoc("stories/0007-old.md");
      expect(bytes).toContain("status: shipped"); // the declared value, not "deprecated"
      expect(bytes).not.toContain("deprecated");
      expect(bytes).toContain("superseded_by: stories/0012-new");
      expect(readDoc("stories/0012-new.md")).toContain("supersedes: stories/0007-old");
    });

    test("(iii) a value OUTSIDE that type's own enum is refused AT LOAD, by name", () => {
      writeStoryProfile("retired"); // not in the Story enum ["open", "shipped"]
      writeStoryDocs();
      let error: LoreError | undefined;
      try {
        loadProfile({ root });
      } catch (cause) {
        error = cause as LoreError;
      }
      expect(error).toBeInstanceOf(LoreError);
      expect(error?.message ?? "").toContain("superseded_status"); // names the key
      expect(error?.message ?? "").toContain('"retired"'); // names the offending value
      expect(error?.message ?? "").toContain('"open", "shipped"'); // quotes the type's own enum
    });
  });

  test("--rewrite-links honors the project profile when re-serializing an inbound concept it reshapes (LORE-88, AC#2)", () => {
    // A Story whose custom-profile-only scalar `tasks:` field is repointed by --rewrite-links (an
    // INBOUND concept, not one of the two supersede principals) — before LORE-88, rewriteInbound's
    // internal re-serialize always fell back to the built-in default profile (tasks as a list),
    // rejecting this file even though it is fully valid per the project's own committed schema.
    mkdirSync(join(root, ".opum/context"), { recursive: true });
    writeFileSync(
      join(root, ".opum/context/profile.toml"),
      '[profile]\nname = "custom"\nokf_version = "0.1"\n\n[base.fields]\ntype = { required = true }\n\n[[types]]\nname = "Story"\nfields = { tasks = { kind = "string" } }\n',
    );
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/bulk.md", "---\ntype: Story\ntasks: T-1\n---\nUses [old](../adr/0007-old.md).\n");

    const { code, report } = supersedeCmd(["adr/0007-old", "adr/0012-new", "--rewrite-links"]);
    expect(code).toBe(EXIT_OK);
    expect(report.rewroteLinks).toBe(true);
    expect(readDoc("stories/bulk.md")).toContain("[old](../adr/0012-new.md)");
    expect(readDoc("stories/bulk.md")).toContain("tasks: T-1"); // custom scalar shape survived, not coerced
  });
});

// ── output rendering ──────────────────────────────────────────────────────────

describe("lore supersede — rendering", () => {
  test("plain mode renders a supersession line, per-file updates, and a summary", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    writeDoc("stories/use.md", "---\ntype: Story\n---\n[it](../adr/0007-old.md)\n");
    const stdout = capture();
    runSupersede({
      root,
      output: { mode: "plain", color: false },
      args: ["adr/0007-old", "adr/0012-new", "--rewrite-links"],
      stdout,
      stderr: capture(),
    });
    const text = stdout.text();
    expect(text).toContain("superseded docs/adr/0007-old.md -> docs/adr/0012-new.md");
    expect(text).toContain("updated docs/stories/use.md");
    expect(text).toMatch(/\d+ files? changed/);
  });

  test("pretty (color) mode renders the same report body", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const stdout = capture();
    runSupersede({
      root,
      output: { mode: "pretty", color: true },
      args: ["adr/0007-old", "adr/0012-new"],
      stdout,
      stderr: capture(),
    });
    expect(stdout.text()).toContain("superseded docs/adr/0007-old.md -> docs/adr/0012-new.md");
    expect(stdout.text()).toMatch(/\d+ files? changed/);
  });
});

// ── router integration ────────────────────────────────────────────────────────

describe("lore supersede — router integration", () => {
  test("`lore supersede` is dispatched and wires through the router", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const code = run(["bun", "lore", "supersede", "adr/0007-old", "adr/0012-new", "--json"], {
      cwd: root,
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(EXIT_OK);
    expect(parseLegacyDoc("adr/0007-old.md").frontmatter.status).toBe("deprecated");
  });

  test("a not_found surfaces exit 3 through the router", () => {
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const code = run(["bun", "lore", "supersede", "adr/ghost", "adr/0012-new", "--json"], {
      cwd: root,
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(EXIT_CODES.not_found);
  });

  test("an already-superseded concept surfaces exit 5 through the router", () => {
    writeDoc("adr/0007-old.md", "---\ntype: ADR\nstatus: deprecated\nsuperseded_by: adr/0012-new\n---\nOld.\n");
    writeDoc("adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
    const code = run(["bun", "lore", "supersede", "adr/0007-old", "adr/0012-new", "--json"], {
      cwd: root,
      stdout: capture(),
      stderr: capture(),
    });
    expect(code).toBe(EXIT_CODES.conflict);
  });
});
