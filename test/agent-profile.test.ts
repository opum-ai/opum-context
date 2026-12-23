import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli";
import { runAgent } from "../src/commands/agent";
import { runCheck } from "../src/commands/check";
import { buildSkillDoc } from "../src/core/agent-bridge";
import { compileAgentContext, renderAgentContextMarkdown } from "../src/core/agent-context";
import { loadAgentProfiles, validateAgentProfileReferences } from "../src/core/agent-profile";
import { loadBundle } from "../src/core/bundle";
import { buildCodexSkillDoc } from "../src/core/codex-bridge";
import { buildManifest } from "../src/core/manifest";
import type { RetrievalGraphLoader } from "../src/core/retrieval";
import { LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture, expectError } from "./helpers";

const JSON_OUTPUT: OutputContext = { mode: "json", color: false };
const PLAIN_OUTPUT: OutputContext = { mode: "plain", color: false };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-agent-profile-"));
  mkdirSync(join(root, "docs"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function doc(rel: string, body: string, title = rel): void {
  const path = join(root, "docs", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    `---\ntype: Reference\ntitle: ${title}\nsummary: Summary for ${title}.\ntags: [evidence]\n---\n${body}`,
  );
}

function profile(name: string, toml: string): void {
  const path = join(root, ".opum/context/agents", `${name}.toml`);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, toml);
}

function specialist(name = "frontend-dev", extra = ""): void {
  profile(
    name,
    `schema_version = 1\nname = "${name}"\ndescription = "Frontend implementation context."\nkind = "specialist"\nmax_tokens = 1200\npinned = ["reference/rules#must-follow"]\nsources = ["specs/ui"]\n${extra}`,
  );
}

function fixture(): void {
  doc("reference/rules.md", "# Must follow\n\nNever expose credentials.\n\n# Other\n\nUnrelated.\n", "Rules");
  doc(
    "specs/ui.md",
    "# Checkout form\n\nUse accessible labels and checkout validation.\n\n## Errors\n\nKeep error focus deterministic.\n\n# Backend\n\nUnrelated storage text.\n",
    "UI design",
  );
}

describe("agent profiles — strict snapshot validation", () => {
  test("a missing profile directory is a valid empty snapshot", () => {
    expect(loadAgentProfiles(root).profiles.size).toBe(0);
  });

  test("loads a valid specialist and validates concept/anchor references", () => {
    fixture();
    specialist();
    const snapshot = loadAgentProfiles(root);
    expect(snapshot.profiles.get("frontend-dev")).toMatchObject({
      kind: "specialist",
      maxTokens: 1200,
      delegates: [],
    });
    expect(() => validateAgentProfileReferences(snapshot, loadBundle(join(root, "docs")))).not.toThrow();
  });

  test("rejects unknown keys, filename/name mismatch, and an invalid description", () => {
    profile(
      "frontend-dev",
      'schema_version = 1\nname = "frontend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["specs/ui"]\nmodel = "x"\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "does not match agent profile schema");

    rmSync(join(root, ".opum/context/agents/frontend-dev.toml"));
    profile(
      "frontend-dev",
      'schema_version = 1\nname = "backend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["specs/ui"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "filename stem");

    rmSync(join(root, ".opum/context/agents/frontend-dev.toml"));
    profile(
      "frontend-dev",
      'schema_version = 1\nname = "frontend-dev"\ndescription = "bad\\nline"\nkind = "specialist"\nsources = ["specs/ui"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "description must be one");
  });

  test("rejects a profile symlink and an uppercase filename/name mismatch", () => {
    const dir = join(root, ".opum/context/agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "outside.toml"), "x = 1\n");
    symlinkSync(join(root, "outside.toml"), join(dir, "frontend-dev.toml"));
    expectSyncError(() => loadAgentProfiles(root), "validation", "regular file");

    rmSync(join(dir, "frontend-dev.toml"));
    profile(
      "Frontend-Dev",
      'schema_version = 1\nname = "frontend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["specs/ui"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "filename stem");
  });

  test("rejects overlapping references, missing delegates, self edges, and cycles", () => {
    profile(
      "bad",
      'schema_version = 1\nname = "bad"\ndescription = "bad"\nkind = "specialist"\npinned = ["specs/ui"]\nsources = ["specs/ui#errors"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "overlapping");

    rmSync(join(root, ".opum/context/agents"), { recursive: true });
    profile(
      "lead",
      'schema_version = 1\nname = "lead"\ndescription = "lead"\nkind = "orchestrator"\ndelegates = ["missing"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "missing profile");

    rmSync(join(root, ".opum/context/agents"), { recursive: true });
    profile(
      "lead",
      'schema_version = 1\nname = "lead"\ndescription = "lead"\nkind = "orchestrator"\ndelegates = ["lead"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "delegates to itself");

    rmSync(join(root, ".opum/context/agents"), { recursive: true });
    profile(
      "one",
      'schema_version = 1\nname = "one"\ndescription = "one"\nkind = "orchestrator"\ndelegates = ["two"]\n',
    );
    profile(
      "two",
      'schema_version = 1\nname = "two"\ndescription = "two"\nkind = "orchestrator"\ndelegates = ["one"]\n',
    );
    expectSyncError(() => loadAgentProfiles(root), "validation", "delegate cycle");
  });

  test("rejects missing concepts and missing GitHub heading anchors", () => {
    fixture();
    specialist();
    const graph = loadBundle(join(root, "docs"));
    const dir = join(root, ".opum/context/agents");
    expect(() => validateAgentProfileReferences(loadAgentProfiles(root), graph)).not.toThrow();
    writeFileSync(
      join(dir, "frontend-dev.toml"),
      'schema_version = 1\nname = "frontend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["missing/x"]\n',
    );
    expectSyncError(
      () => validateAgentProfileReferences(loadAgentProfiles(root), graph),
      "validation",
      "missing concept",
    );
    writeFileSync(
      join(dir, "frontend-dev.toml"),
      'schema_version = 1\nname = "frontend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["specs/ui#missing"]\n',
    );
    expectSyncError(
      () => validateAgentProfileReferences(loadAgentProfiles(root), graph),
      "validation",
      "missing heading",
    );
  });

  test("retitling a section a profile PINS fails loudly; it never resolves elsewhere (LCLI-722)", () => {
    // The reshape pins sub-sections by anchor, so a profile's pin is now a SLUG, and a heading is
    // prose a later editor may retitle. This pins the failure that must survive that: the old slug
    // resolves to nothing and the compile STOPS with a named error, rather than the pin quietly
    // landing on a neighbouring section or on the whole document.
    const body = (heading: string): string =>
      `# Contract\n\n## 2. The envelope\n\nIntro prose for the section.\n\n### ${heading}\n\nThe kind registry body.\n\n### 2.2 Other\n\nOther body.\n`;
    doc("reference/contract.md", body("2.1 The kind registry"), "Probe contract");
    profile(
      "pin-holder",
      'schema_version = 1\nname = "pin-holder"\ndescription = "Pins a sub-section by anchor."\nkind = "specialist"\nmax_tokens = 1200\npinned = ["reference/contract#21-the-kind-registry"]\nsources = []\n',
    );
    const compile = () =>
      compileAgentContext(loadAgentProfiles(root), loadBundle(join(root, "docs")), "pin-holder", "checkout");

    // POSITIVE CONTROL, and the reason the failure below is about the anchor rather than a broken
    // fixture: with the heading present the pin resolves to EXACTLY that section — not to the whole
    // document, which a silent fallback would have produced.
    const ok = compile();
    expect(ok.pinned.map((item) => item.reference)).toEqual(["reference/contract#21-the-kind-registry"]);
    expect(ok.pinned[0]?.body).toContain("The kind registry body");
    expect(ok.pinned[0]?.body).not.toContain("Other body");

    // The retitle. The new slug (`21-the-kind-registry-renamed`) is a heading; the pinned one is not.
    doc("reference/contract.md", body("2.1 The kind registry (renamed)"), "Probe contract");
    let thrown: unknown;
    try {
      compile();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LoreError);
    expect((thrown as LoreError).type).toBe("validation");
    expect((thrown as LoreError).message).toContain(
      'references missing heading "reference/contract#21-the-kind-registry"',
    );
  });
});

describe("agent context compiler", () => {
  test("preserves pins, ranks only allowed sections, reports provenance, and is byte deterministic", () => {
    fixture();
    specialist();
    const snapshot = loadAgentProfiles(root);
    const graph = loadBundle(join(root, "docs"));
    const first = compileAgentContext(snapshot, graph, "frontend-dev", "implement checkout form errors", 900);
    const second = compileAgentContext(snapshot, graph, "frontend-dev", "implement checkout form errors", 900);
    expect(first).toEqual(second);
    expect(first.pinned.map((item) => item.reference)).toEqual(["reference/rules#must-follow"]);
    expect(first.pinned[0]?.body).toContain("Never expose credentials");
    expect(first.sections.length).toBeGreaterThan(0);
    expect(first.sections.every((item) => item.conceptId === "specs/ui")).toBe(true);
    expect(first.sections[0]?.body).toContain("Checkout");
    const selected = first.sections[0] as NonNullable<(typeof first.sections)[number]>;
    const breadcrumb = selected.breadcrumb === undefined ? "" : `; section: ${selected.breadcrumb}`;
    const score = selected.score?.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
    const selectedBytes = [
      `### ${selected.reference}`,
      `Source: ${selected.sourcePath}${breadcrumb}; score: ${score}; digest: ${selected.contentDigest}`,
      "",
      selected.body.replace(/\n+$/, ""),
    ].join("\n");
    expect(selected.tokenEstimate).toBe(Math.ceil(selectedBytes.length / 4));
    expect(first.tokenEstimate).toBeLessThanOrEqual(900);
    expect(first.packDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(renderAgentContextMarkdown(first)).toContain("Evidence only");
    expect(renderAgentContextMarkdown(first)).not.toContain(root);
  });

  test("fails when fixed metadata plus mandatory pins cannot fit", () => {
    fixture();
    specialist();
    expectSyncError(
      () => compileAgentContext(loadAgentProfiles(root), loadBundle(join(root, "docs")), "frontend-dev", "x", 20),
      "validation",
      "mandatory evidence",
    );
  });

  test("an orchestrator includes only its own evidence and direct delegate roster", () => {
    fixture();
    specialist("frontend-dev");
    profile(
      "lead",
      'schema_version = 1\nname = "lead"\ndescription = "Route implementation work."\nkind = "orchestrator"\nmax_tokens = 1200\npinned = ["reference/rules#must-follow"]\ndelegates = ["frontend-dev"]\n',
    );
    const data = compileAgentContext(
      loadAgentProfiles(root),
      loadBundle(join(root, "docs")),
      "lead",
      "route checkout",
      1000,
    );
    expect(data.delegates).toEqual([
      { name: "frontend-dev", kind: "specialist", description: "Frontend implementation context." },
    ]);
    expect(data.catalog.map((entry) => entry.conceptId)).toEqual(["reference/rules"]);
    expect(renderAgentContextMarkdown(data)).not.toContain("accessible labels");
  });

  test("splits oversized regions only between complete Markdown blocks", () => {
    fixture();
    const items = Array.from(
      { length: 220 },
      (_, index) => `- block item ${index}${index === 219 ? " needle-item" : ""}`,
    ).join("\n");
    doc(
      "specs/ui.md",
      `# Long evidence\n\n${items}\n\n\`\`\`ts\nconst sentinel = "complete-code-block";\n\`\`\`\n`,
      "UI design",
    );
    specialist();
    const data = compileAgentContext(
      loadAgentProfiles(root),
      loadBundle(join(root, "docs")),
      "frontend-dev",
      "needle-item",
      2500,
    );
    const list = data.sections.find((item) => item.body.includes("needle-item"));
    expect(list?.body).toStartWith("- block item 0");
    expect(list?.body).toContain("- block item 219 needle-item");
    expect(list?.body).not.toContain("```ts");
  });
});

describe("agent context compiler — a qualified reference bare, with no --workspace (LCLI-448)", () => {
  // A bare compile has exactly one bundle, so a `member::id` reference can only ever mean "this
  // one" — this is what lets a profile pin its own repository's docs safely whether it is compiled
  // bare or via --workspace, without forking the profile. Found as a real crash while compiling a
  // real cross-repo profile bare: `validateAgentProfileReferences` deliberately skips a `::`
  // reference (it is workspace-only, LCLI-432), so nothing re-checked one before this bare path
  // dereferenced `graph.concepts.get(...)` as if it could never be undefined.
  test("resolves against the bare bundle, ignoring the qualifier", () => {
    fixture();
    profile(
      "qualified",
      'schema_version = 1\nname = "qualified"\ndescription = "Pins its own repo explicitly."\nkind = "specialist"\nmax_tokens = 1200\npinned = ["myrepo::reference/rules#must-follow"]\n',
    );
    const data = compileAgentContext(
      loadAgentProfiles(root),
      loadBundle(join(root, "docs")),
      "qualified",
      "any task",
      900,
    );
    expect(data.pinned[0]?.conceptId).toBe("reference/rules");
    expect(data.pinned[0]?.body).toContain("Never expose credentials");
    expect(data.catalog[0]).toMatchObject({ reference: "myrepo::reference/rules#must-follow", reason: "pinned" });
  });

  test("a qualified reference that still does not resolve fails cleanly, not with an uncaught crash", () => {
    fixture();
    profile(
      "qualified",
      'schema_version = 1\nname = "qualified"\ndescription = "Pins a doc that does not exist."\nkind = "specialist"\nmax_tokens = 1200\npinned = ["myrepo::reference/does-not-exist"]\n',
    );
    expectSyncError(
      () => compileAgentContext(loadAgentProfiles(root), loadBundle(join(root, "docs")), "qualified", "any task", 900),
      "validation",
      'references missing concept "myrepo::reference/does-not-exist"',
    );
  });
});

describe("lore agent command", () => {
  test("lore check rejects invalid agent profile references before reporting", () => {
    fixture();
    profile(
      "frontend-dev",
      'schema_version = 1\nname = "frontend-dev"\ndescription = "ok"\nkind = "specialist"\nsources = ["missing/x"]\n',
    );
    expectSyncError(() => runCheck({ root, output: JSON_OUTPUT, args: [] }), "validation", "missing concept");
  });

  test("generated Claude and Codex guidance carries the stable opt-in without native-agent generation", () => {
    for (const guidance of [buildSkillDoc(), buildCodexSkillDoc()]) {
      expect(guidance).toContain("Opum Context profile:");
      expect(guidance).toContain("opum-context agent context <name> --task");
      expect(guidance).toContain("does not create or patch native agents");
      // LCLI-573 retired the Backlog/.codex preflight section; what survives is the accurate fact
      // that only the Backlog backend makes these commands commit.
      expect(guidance).not.toContain("Commit-side-effect preflight");
      expect(guidance).toContain("commit tracker files only when the");
      expect(guidance).toContain("workspace");
      expect(guidance).toContain("provenance");
    }
  });

  test("list and show expose stable JSON contracts", async () => {
    fixture();
    specialist();
    const stdout = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args: ["list"], stdout })).toBe(0);
    let envelope = JSON.parse(stdout.text()) as { kind: string; data: { profiles: unknown[] } };
    expect(envelope.kind).toBe("agent.profiles");
    expect(envelope.data.profiles).toHaveLength(1);

    const shown = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args: ["show", "frontend-dev"], stdout: shown })).toBe(0);
    envelope = JSON.parse(shown.text()) as typeof envelope;
    expect(envelope.kind).toBe("agent.profile");
  });

  test("context supports plain/JSON output and indexed/reference byte parity", async () => {
    fixture();
    specialist();
    const graph = loadBundle(join(root, "docs"));
    const reference: RetrievalGraphLoader = async () => ({ graph, backend: "reference" });
    const indexed: RetrievalGraphLoader = async () => ({ graph, backend: "indexed" });
    const args = ["context", "frontend-dev", "--task", "checkout errors", "--max-tokens", "900"];
    const one = capture();
    const two = capture();
    expect(await runAgent({ root, output: PLAIN_OUTPUT, args, stdout: one, retrieval: reference })).toBe(0);
    expect(await runAgent({ root, output: PLAIN_OUTPUT, args, stdout: two, retrieval: indexed })).toBe(0);
    expect(one.text()).toBe(two.text());

    const json = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args, stdout: json, retrieval: reference })).toBe(0);
    expect(JSON.parse(json.text()).kind).toBe("agent.context.export");
  });

  test("every agent action emits a kind declared in its manifest entry", async () => {
    fixture();
    specialist();
    const graph = loadBundle(join(root, "docs"));
    const retrieval: RetrievalGraphLoader = async () => ({ graph, backend: "reference" });
    const invocations: readonly (readonly string[])[] = [
      ["list"],
      ["show", "frontend-dev"],
      ["context", "frontend-dev", "--task", "checkout errors"],
    ];
    const emittedKinds: string[] = [];
    for (const args of invocations) {
      const stdout = capture();
      expect(await runAgent({ root, output: JSON_OUTPUT, args, stdout, retrieval })).toBe(0);
      emittedKinds.push((JSON.parse(stdout.text()) as { kind: string }).kind);
    }

    const manifest = buildManifest().commands.find((command) => command.name === "agent");
    expect(manifest).toBeDefined();
    const declaredKinds = new Set([manifest?.kind, ...(manifest?.resultKinds ?? [])]);
    for (const kind of emittedKinds) expect(declaredKinds).toContain(kind);
  });

  test("router dispatches the singular family and preserves the plural command", async () => {
    fixture();
    specialist();
    const stdout = capture();
    const stderr = capture();
    expect(await run(["bun", "lore", "agent", "list", "--json"], { cwd: root, stdout, stderr, isTTY: false })).toBe(0);
    expect(JSON.parse(stdout.text()).kind).toBe("agent.profiles");
    const help = capture();
    expect(
      await run(["bun", "lore", "help", "agent", "--json"], { cwd: root, stdout: help, stderr, isTTY: false }),
    ).toBe(0);
    expect(JSON.parse(help.text()).data.commands[0].name).toBe("agent");
    // Regression (LCLI-350): the manifest-declared default kind must equal the kind
    // the primary `list` action actually emits, so registry consumers can discover it.
    const manifestEntry = JSON.parse(help.text()).data.commands[0];
    expect(manifestEntry.kind).toBe("agent.profiles");
    expect(manifestEntry.resultKinds).toContain("agent.profiles");
  });

  test("validates action arity, task exclusivity, force, budget, and unknown profile", async () => {
    fixture();
    specialist();
    await expectErrorAsync(() => runAgent({ root, output: JSON_OUTPUT, args: [] }), "usage", "needs an action");
    await expectErrorAsync(
      () =>
        runAgent({ root, output: JSON_OUTPUT, args: ["context", "frontend-dev", "--task", "x", "--task-file", "x"] }),
      "usage",
      "exactly one",
    );
    await expectErrorAsync(
      () => runAgent({ root, output: JSON_OUTPUT, args: ["context", "frontend-dev", "--task", "x", "--force"] }),
      "usage",
      "requires --out",
    );
    await expectErrorAsync(
      () =>
        runAgent({ root, output: JSON_OUTPUT, args: ["context", "frontend-dev", "--task", "x", "--max-tokens", "0"] }),
      "usage",
      "invalid --max-tokens",
    );
    await expectErrorAsync(
      () => runAgent({ root, output: JSON_OUTPUT, args: ["show", "missing"] }),
      "not_found",
      "not found",
    );
  });

  test("writes atomically, refuses silent overwrite/path escape/symlinks, and supports --force", async () => {
    fixture();
    specialist();
    const base = [
      "context",
      "frontend-dev",
      "--task",
      "checkout",
      "--max-tokens",
      "900",
      "--out",
      ".opum/context/cache/contexts/x.md",
    ];
    const created = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args: base, stdout: created })).toBe(0);
    const path = join(root, ".opum/context/cache/contexts/x.md");
    expect(existsSync(path)).toBe(true);
    const bytes = readFileSync(path, "utf8");
    expect(JSON.parse(created.text()).data.write.action).toBe("created");

    const unchanged = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args: base, stdout: unchanged })).toBe(0);
    expect(JSON.parse(unchanged.text()).data.write.action).toBe("unchanged");
    expect(readFileSync(path, "utf8")).toBe(bytes);

    writeFileSync(path, "different\n");
    await expectErrorAsync(() => runAgent({ root, output: JSON_OUTPUT, args: base }), "conflict", "cannot overwrite");
    const updated = capture();
    expect(await runAgent({ root, output: JSON_OUTPUT, args: [...base, "--force"], stdout: updated })).toBe(0);
    expect(JSON.parse(updated.text()).data.write.action).toBe("updated");

    await expectErrorAsync(
      () =>
        runAgent({ root, output: JSON_OUTPUT, args: ["context", "frontend-dev", "--task", "x", "--out", "../x.md"] }),
      "usage",
      "inside the repo",
    );

    const outside = mkdtempSync(join(tmpdir(), "lore-agent-out-"));
    try {
      rmSync(join(root, ".opum/context/cache"), { recursive: true, force: true });
      mkdirSync(join(root, ".opum/context"), { recursive: true });
      symlinkSync(outside, join(root, ".opum/context/cache"));
      await expectErrorAsync(() => runAgent({ root, output: JSON_OUTPUT, args: base }), "conflict", "symlink");
      expect(existsSync(join(outside, "contexts/x.md"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("reads a confined non-symlink task file or the injected task-file seam", async () => {
    fixture();
    specialist();
    writeFileSync(join(root, "task.txt"), "checkout labels");
    const real = capture();
    expect(
      await runAgent({
        root,
        output: JSON_OUTPUT,
        args: ["context", "frontend-dev", "--task-file", "task.txt", "--max-tokens", "900"],
        stdout: real,
      }),
    ).toBe(0);
    expect(JSON.parse(real.text()).data.task).toBe("checkout labels");

    const stdout = capture();
    expect(
      await runAgent({
        root,
        output: JSON_OUTPUT,
        args: ["context", "frontend-dev", "--task-file", "task.txt", "--max-tokens", "900"],
        stdout,
        readTaskFile: (path) => (path === "task.txt" ? "checkout labels" : ""),
      }),
    ).toBe(0);
    expect(JSON.parse(stdout.text()).data.task).toBe("checkout labels");

    await expectErrorAsync(
      () =>
        runAgent({
          root,
          output: JSON_OUTPUT,
          args: ["context", "frontend-dev", "--task-file", "../task.txt", "--max-tokens", "900"],
        }),
      "usage",
      "inside the repo",
    );
    symlinkSync(join(root, "task.txt"), join(root, "task-link.txt"));
    await expectErrorAsync(
      () =>
        runAgent({
          root,
          output: JSON_OUTPUT,
          args: ["context", "frontend-dev", "--task-file", "task-link.txt", "--max-tokens", "900"],
        }),
      "conflict",
      "symlink",
    );
  });
});

async function expectErrorAsync(
  runError: () => Promise<unknown>,
  type: LoreError["type"],
  message: string,
): Promise<void> {
  try {
    await runError();
    throw new Error("expected LoreError");
  } catch (error) {
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).type).toBe(type);
    expect(String((error as Error).message)).toContain(message);
  }
}

function expectSyncError(runError: () => unknown, type: LoreError["type"], message: string): void {
  const error = expectError(type, runError);
  expect(error.message).toContain(message);
}
