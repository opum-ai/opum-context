import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
/** The repository's real slug (it is already `opum-ai/opum-context`), which every release manifest must route to. */
const CANONICAL_SLUG = "opum-ai/opum-context";
/**
 * The slug the DOCUMENTATION still states. The prose sweep that flips it is P10 (OCTX-840), so it
 * stays a separate constant: the manifest assertion can tighten onto the real slug now without the
 * documentation tests going red while their carrier has not landed.
 */
const DOCUMENTED_SLUG = "opum-ai/lore-cli";
const CANONICAL_REPOSITORY_URL = `git+https://github.com/${CANONICAL_SLUG}.git`;
const STALE_OPERATIONAL_SLUGS = ["jeremy-newhouse/lore"];

/**
 * Slugs left behind by the move of the Opum product family to `opum-ai` — both
 * CLI repositories on 2026-08-01, the remaining seven on 2026-08-09. The former
 * routes still redirect and answer 200, so a stale citation looks healthy to any
 * existence check; only a literal scan catches it. These carry no decision-time
 * provenance value — unlike `jeremy-newhouse/lore`, which ADR-0001 legitimately
 * records — so they must appear in no documentation file at all.
 *
 * A **pattern, not a list**. This was `["salient-data/lore-cli",
 * "salient-data/quest-cli"]`: an enumeration correct on the day it was written,
 * which the seven repositories that moved on 2026-08-09 would each have passed
 * unexamined. Matching the family by prefix covers a repository created after
 * this line was last read. `salient-data` still legitimately owns unrelated
 * repositories — `jira-cli`, `conf-cli`, `skadi` — which this deliberately
 * spares, so the pattern is scoped to the four family prefixes rather than to
 * the owner alone.
 */
const ORG_MOVE_STALE_SLUG = /salient-data\/(?:lore|quest|opum|glyph)-[a-z0-9-]+/;

/** All matches of the family pattern in `body`, as concrete slugs for reporting. */
function staleFamilySlugs(body: string): string[] {
  return body.match(new RegExp(ORG_MOVE_STALE_SLUG, "g")) ?? [];
}
const CANONICAL_NPM_PACKAGE = "@opum-ai/context";
const STALE_NPM_PACKAGE = "@salient-data/lore";
/**
 * DEC-317 Q2: the module is `@opum-ai/context` and `@opum-ai/lore` becomes its alias package
 * (P7, OCTX-835). After P3 both are canonical product names, so a routing file may name either;
 * P3b renames the release machinery and P10 the prose, and neither needs this list flipped.
 */
const CANONICAL_NPM_NAMES = [CANONICAL_NPM_PACKAGE, "@opum-ai/lore"];
/** P3b renamed release.yml's tarballs (OCTX-831 machinery); this is now the only prefix release tooling emits. */
const CANONICAL_NPM_TARBALL_PREFIX = "opum-ai-context";
const STALE_NPM_TARBALL_PREFIX = "salient-data-lore";

const PLATFORM_PACKAGES = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];
/**
 * `CLAUDE.md` deliberately dropped (OPAG-70, 2026-09-09): it no longer carries the
 * fleet-operating block, repository profile, or portfolio-routing prose that used to state the
 * canonical slug — those moved to `@~/.claude/opum-fleet-operating.md`, outside this repository.
 * CLAUDE.md is still covered by the disk-wide stale-slug scan below (`everyDocument()`), just not
 * held to "must state the canonical slug," since it is no longer where a reader looks that up.
 */
const OPERATIONAL_DOCUMENTS = [
  "README.md",
  "CHANGELOG.md",
  "docs/index.md",
  "docs/reference/lore-cli-documentation-ownership.md",
  "docs/reference/lore-cli-release-truth.md",
  "docs/reference/tech-stack.md",
  "docs/runbooks/release-publishing.md",
];
const PACKAGE_OPERATIONAL_FILES = [
  "package.json",
  "bun.lock",
  "bin/opum-context.cjs",
  ".github/workflows/release.yml",
  "benchmark/ladybug/package-qualification.ts",
  "benchmark/ladybug/qualification-evidence.ts",
  "test/bin-lore.test.ts",
  "test/ladybug-qualification-evidence.test.ts",
  "README.md",
  "ECK-ALIGNMENT.md",
  "docs/index.md",
  "docs/adr/0001-runtime-build-distribution.md",
  "docs/adr/0007-validation-and-coherence.md",
  "docs/reference/lore-cli-release-truth.md",
  "docs/reference/tech-stack.md",
  "docs/runbooks/release-publishing.md",
];

function text(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

/**
 * Files allowed to carry a superseded identity, each for a stated reason. A
 * curated *allowlist* is safe where a curated *scan list* is not: adding an entry
 * here is a visible widening that `the exemption set is exactly what is expected`
 * fails on, whereas a file omitted from a scan list is simply never examined.
 */
const PROVENANCE_EXEMPT = new Map([
  ["CHANGELOG.md", "records the superseded @salient-data/lore package family as release history"],
  ["docs/adr/0001-runtime-build-distribution.md", "records jeremy-newhouse/lore as its decision-time repository"],
  ["test/repository-location.test.ts", "defines the superseded identifiers this gate searches for"],
  [
    "test/fixtures/lcli680/LCLI-289.json",
    "a byte-for-byte copy of an archived tracker record (DEC-322 L4), provenance rather than routing",
  ],
  [
    "test/fixtures/lcli680/LCLI-380.json",
    "a byte-for-byte copy of an archived tracker record (DEC-322 L4), provenance rather than routing",
  ],
]);

/**
 * Every file Git tracks, excluding `backlog/` and `.quest/tasks/` (plus
 * `.quest/migrations/`, which embeds a full copy of every migrated record),
 * whose task and campaign records are immutable provenance of past decisions
 * rather than operational instructions. `.quest/workspace.toml` stays in
 * scope — it is operational configuration, not task provenance.
 *
 * Tracked, not on-disk: a brand-new file is invisible here until it is staged,
 * which is the right boundary for a gate about what this repository *records* and
 * is exact in CI, where the tree is always committed. `everyDocument` scans the
 * filesystem instead, so unstaged markdown is still covered.
 */
function everyTrackedFile(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(
      (path) =>
        path !== "" &&
        !path.startsWith("backlog/") &&
        // Every Quest RECORD directory, not just the active one. A task record is a
        // historical account and routinely quotes the repository identity that was
        // current when it was written; that is the point of the record. Excluding
        // `.quest/tasks/` alone made the gate fire the moment a task was COMPLETED and
        // its file moved to `.quest/completed/` — the same bytes, newly in scope, so
        // closing a task could fail CI on prose nobody had touched (LCLI-278, which
        // cites `repos/jeremy-newhouse/lore/environments` in its own 2026-07 problem
        // statement). Rewriting a closed record to satisfy a routing gate would falsify
        // it, so the exclusion covers the records instead.
        !path.startsWith(".quest/tasks/") &&
        !path.startsWith(".quest/completed/") &&
        !path.startsWith(".quest/archive/") &&
        !path.startsWith(".quest/migrations/"),
    );
}

/** Every tracked markdown document: the whole `docs/` bundle plus root-level markdown. */
function everyDocument(): string[] {
  const roots = [join(ROOT, "docs")];
  const found = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name);

  for (const dir of roots) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      found.push(relative(ROOT, join(entry.parentPath, entry.name)));
    }
  }

  return found.sort();
}

describe("canonical repository location", () => {
  test("every release manifest uses the exact canonical GitHub repository URL", () => {
    const paths = ["package.json", ...PLATFORM_PACKAGES.map((name) => `npm/${name}/package.json`)];

    for (const path of paths) {
      const manifest = JSON.parse(text(path)) as { repository?: { url?: string } };
      expect(manifest.repository?.url).toBe(CANONICAL_REPOSITORY_URL);
    }
  });

  test("active operational documentation uses the canonical slug without a stale self-repository route", () => {
    for (const path of OPERATIONAL_DOCUMENTS) {
      const body = text(path);
      // OCTX-958 moved README's strict-check action route to the canonical slug ahead of the
      // P10 (OCTX-840) prose sweep of the remaining operational documents.
      expect(body).toContain(path === "README.md" ? CANONICAL_SLUG : DOCUMENTED_SLUG);
      for (const stale of STALE_OPERATIONAL_SLUGS) expect(body).not.toContain(stale);
      expect(staleFamilySlugs(body)).toEqual([]);
    }
  });

  // Scope: markdown on disk, which is NARROWER than the repository. The
  // repository-wide guarantee is `no tracked file anywhere carries a superseded
  // package or repository identity` below; this one adds only the ability to see
  // an unstaged file, which `git ls-files` cannot. Do not read a pass here as
  // repository-wide coverage.
  test("no markdown file on disk cites a former-org CLI route", () => {
    const documents = everyDocument();
    // Guard the guard: a scan that silently found nothing to read would pass vacuously.
    expect(documents.length).toBeGreaterThan(20);
    expect(documents).toContain("CLAUDE.md");

    const offenders = documents.flatMap((path) => staleFamilySlugs(text(path)).map((stale) => `${path}: ${stale}`));

    expect(offenders).toEqual([]);
  });

  test("ADR-0001 classifies its decision-time repository as historical provenance", () => {
    const body = text("docs/adr/0001-runtime-build-distribution.md");
    expect(body).toContain("github.com/jeremy-newhouse/lore");
    expect(body).toContain("historical provenance");
    expect(body).toContain(`github.com/${DOCUMENTED_SLUG}`);
  });
});

describe("canonical npm package family", () => {
  test("the launcher and all platform manifests use the exact @opum-ai names", () => {
    const root = JSON.parse(text("package.json")) as {
      name?: string;
      optionalDependencies?: Record<string, string>;
      version?: string;
    };
    const expectedPlatformNames = PLATFORM_PACKAGES.map((name) => `${CANONICAL_NPM_PACKAGE}-${name}`).sort();

    expect(root.name).toBe(CANONICAL_NPM_PACKAGE);
    expect(Object.keys(root.optionalDependencies ?? {}).sort()).toEqual(expectedPlatformNames);

    for (const platform of PLATFORM_PACKAGES) {
      const manifest = JSON.parse(text(`npm/${platform}/package.json`)) as { name?: string; version?: string };
      expect(manifest.name).toBe(`${CANONICAL_NPM_PACKAGE}-${platform}`);
      expect(manifest.version).toBe(root.version);
    }
  });

  test("the six platform manifests describe themselves as Opum Context programs", () => {
    const descriptions: Record<string, string> = {
      "darwin-arm64":
        "Opum Context program for macOS (Apple Silicon, arm64). Do not depend on this directly — install @opum-ai/context.",
      "darwin-x64":
        "Opum Context program for macOS (Intel, x64, baseline). Do not depend on this directly — install @opum-ai/context.",
      "linux-arm64":
        "Opum Context program for Linux (arm64). Do not depend on this directly — install @opum-ai/context.",
      "linux-x64":
        "Opum Context program for Linux (x64, baseline). Do not depend on this directly — install @opum-ai/context.",
      "win32-arm64":
        "Opum Context program for Windows (arm64). Do not depend on this directly — install @opum-ai/context.",
      "win32-x64":
        "Opum Context program for Windows (x64, baseline). Do not depend on this directly — install @opum-ai/context.",
    };
    for (const platform of PLATFORM_PACKAGES) {
      const manifest = JSON.parse(text(`npm/${platform}/package.json`)) as { description?: string };
      expect(`${platform}: ${manifest.description}`).toBe(`${platform}: ${descriptions[platform]}`);
    }
  });

  test("active package routing names the module or its alias, with no legacy @salient-data identity", () => {
    for (const path of PACKAGE_OPERATIONAL_FILES) {
      const body = text(path);
      expect(CANONICAL_NPM_NAMES.some((name) => body.includes(name))).toBe(true);
      expect(body).not.toContain(STALE_NPM_PACKAGE);
    }
  });

  test("no tracked file anywhere carries a superseded package or repository identity", () => {
    const tracked = everyTrackedFile();
    // Guard the guard: a scan that found nothing to read would pass vacuously.
    expect(tracked.length).toBeGreaterThan(100);
    expect(tracked).toContain("package.json");

    // A silently widened exemption set would hide real offenders, so pin it exactly.
    expect([...PROVENANCE_EXEMPT.keys()].sort()).toEqual([
      "CHANGELOG.md",
      "docs/adr/0001-runtime-build-distribution.md",
      "test/fixtures/lcli680/LCLI-289.json",
      "test/fixtures/lcli680/LCLI-380.json",
      "test/repository-location.test.ts",
    ]);

    const superseded = [STALE_NPM_PACKAGE, ...STALE_OPERATIONAL_SLUGS];
    const offenders = tracked
      .filter((path) => !PROVENANCE_EXEMPT.has(path))
      .flatMap((path) => {
        const body = text(path);
        return [...superseded.filter((stale) => body.includes(stale)), ...staleFamilySlugs(body)].map(
          (stale) => `${path}: ${stale}`,
        );
      });

    expect(offenders).toEqual([]);
  });

  test("release and qualification code derive tarball names from the @opum-ai scope", () => {
    for (const path of [".github/workflows/release.yml", "benchmark/ladybug/package-qualification.ts"]) {
      const body = text(path);
      expect(body).toContain(CANONICAL_NPM_TARBALL_PREFIX);
      expect(body).not.toContain(STALE_NPM_TARBALL_PREFIX);
    }
  });
});
