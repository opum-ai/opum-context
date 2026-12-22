/**
 * Strict, repository-resident context profiles for the singular `lore agent`
 * command family. Profiles are portable retrieval policy only: they name an
 * explicit set of Lore concepts/sections and an optional direct-delegate roster.
 */

import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import GithubSlugger from "github-slugger";
import type { Heading, Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { dataPath } from "../adapters/data-directory";
import { errnoCode, LoreError } from "../errors";
import { type BundleGraph, nodeText } from "./bundle";
import { startedName } from "./command-name";
import { idFromPath } from "./concept";
import { compareCodeUnits } from "./order";

export const AGENT_PROFILES_DIR = ".lore/agents";
export const DEFAULT_AGENT_MAX_TOKENS = 8_000;

export type AgentProfileKind = "specialist" | "orchestrator";

export interface AgentProfileReference {
  readonly raw: string;
  readonly conceptId: string;
  readonly anchor?: string;
  readonly normalized: string;
}

/**
 * The context-budget targets a profile declares, in lore's own spelling (camelCase of the TOML
 * snake_case keys). Every class is optional: a profile that declares none is measured but reported
 * without a target, so adding `[targets]` is purely additive to an existing profile.
 */
export interface AgentProfileTargets {
  readonly policyAndRole?: number;
  readonly taskContract?: number;
  readonly taskEvidence?: number;
  readonly loreSubtotal?: number;
}

export interface AgentProfile {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly description: string;
  readonly kind: AgentProfileKind;
  readonly maxTokens: number;
  readonly targets: AgentProfileTargets;
  readonly pinned: readonly AgentProfileReference[];
  readonly sources: readonly AgentProfileReference[];
  readonly delegates: readonly string[];
  readonly path: string;
}

export interface AgentProfileSnapshot {
  readonly profiles: ReadonlyMap<string, AgentProfile>;
  /** The active agent-profile directory, resolved through `dataPath(root, AGENT_PROFILES_DIR)`. */
  readonly agentProfilesDir?: string;
}

const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Per-class context-budget TARGETS a role profile declares (MDL-7 and ODOC-437 AC3). These are
 * design-default TARGETS the compiler measures a COMPILED pack against and reports — they are NOT
 * ceilings enforced before a request (`max_tokens` stays the ceiling). The three measured classes
 * plus the lore subtotal are the parts of a worker's startup prompt that lore composes; the initial
 * code map and the harness/tools floor are composed by opum-cli and are reported not-applicable.
 */
const ProfileTargetsSchema = z.strictObject({
  policy_and_role: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  task_contract: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  task_evidence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  lore_subtotal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});

const ProfileFileSchema = z.strictObject({
  schema_version: z.literal(1),
  name: z.string(),
  description: z.string(),
  kind: z.enum(["specialist", "orchestrator"]),
  max_tokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  targets: ProfileTargetsSchema.optional(),
  pinned: z.array(z.string()).optional(),
  sources: z.array(z.string()).optional(),
  delegates: z.array(z.string()).optional(),
});

type ProfileFile = z.infer<typeof ProfileFileSchema>;

/** Load every direct `.toml` profile as one validated deterministic snapshot. */
export function loadAgentProfiles(root: string): AgentProfileSnapshot {
  const agentProfilesDir = dataPath(root, AGENT_PROFILES_DIR);
  const dir = join(root, agentProfilesDir);
  const entries = readProfileDirectory(dir, agentProfilesDir);
  if (entries === undefined) {
    return { profiles: new Map(), agentProfilesDir };
  }

  const profiles = new Map<string, AgentProfile>();
  const foldedNames = new Map<string, string>();
  for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
    if (!entry.name.endsWith(".toml")) continue;
    // OCTX-833: the directory above is read through dataPath, so the repo-relative path this
    // record carries (used to stat the file for its revision and to name it in messages) must be
    // rebased the same way. A legacy-literal path made every agent-binding consumer ENOENT in a
    // `.opum/context` repository.
    const relPath = dataPath(root, `${AGENT_PROFILES_DIR}/${entry.name}`);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw validation(
        `${relPath} must be a regular file, not a symlink or directory`,
        `replace ${relPath} with a regular TOML file`,
        { path: relPath },
      );
    }
    const stem = entry.name.slice(0, -".toml".length);
    const folded = stem.toLowerCase();
    const previous = foldedNames.get(folded);
    if (previous !== undefined) {
      throw validation(
        `agent profile filenames "${previous}" and "${entry.name}" collide by case`,
        "rename one profile so every filename is unique on case-insensitive filesystems",
        { path: relPath },
      );
    }
    foldedNames.set(folded, entry.name);
    const parsed = parseProfileFile(readProfileFile(join(dir, entry.name), relPath), relPath);
    const profile = compileProfile(parsed, stem, relPath);
    profiles.set(profile.name, profile);
  }

  validateDelegateGraph(profiles, agentProfilesDir);
  return { profiles, agentProfilesDir };
}

/** Resolve every declared concept/anchor against one verified retrieval snapshot. */
export function validateAgentProfileReferences(snapshot: AgentProfileSnapshot, graph: BundleGraph): void {
  const slugs = new Map<string, ReadonlySet<string>>();
  for (const profile of snapshot.profiles.values()) {
    for (const reference of [...profile.pinned, ...profile.sources]) {
      // An explicitly qualified reference (`member::path`) is meaningful only under `--workspace`
      // (LCLI-432) and is validated there, per compile, against the actual workspace graph. This
      // (bare) validation runs unconditionally for EVERY profile on EVERY `lore agent` invocation —
      // list/show included, not just the profile actually being compiled — so without this skip, a
      // repository could never add an orchestration profile carrying a cross-repo pin without
      // breaking every other profile's `lore agent list`/`show`/bare `context` in the same
      // repository. A bare bundle never produces a `::`-qualified concept id on its own
      // (namespacing happens only inside `buildWorkspaceProjection`), so this is an unambiguous
      // signal, never a bare-mode typo silently let through.
      if (reference.conceptId.includes("::")) continue;
      const concept = graph.concepts.get(reference.conceptId);
      if (concept === undefined) {
        throw validation(
          `${profile.path} references missing concept "${reference.conceptId}"`,
          "fix the profile reference or add the concept to the active bundle",
          { path: profile.path, reference: reference.normalized },
        );
      }
      if (reference.anchor === undefined) continue;
      let headings = slugs.get(concept.id);
      if (headings === undefined) {
        headings = headingSlugs(concept.body);
        slugs.set(concept.id, headings);
      }
      if (!headings.has(reference.anchor)) {
        throw validation(
          `${profile.path} references missing heading "${reference.normalized}"`,
          "use a GitHub-compatible heading anchor that exists in the referenced concept",
          { path: profile.path, reference: reference.normalized },
        );
      }
    }
  }
}

export function findAgentProfile(snapshot: AgentProfileSnapshot, name: string): AgentProfile {
  const profile = snapshot.profiles.get(name);
  if (profile !== undefined) return profile;
  const agentProfilesDir = snapshot.agentProfilesDir ?? dataPath(process.cwd(), AGENT_PROFILES_DIR);
  throw new LoreError(
    "not_found",
    `agent profile "${name}" was not found`,
    `add ${agentProfilesDir}/${name}.toml or run \`${startedName()} agent list\``,
    { profile: name },
  );
}

function readProfileDirectory(dir: string, relDir: string): Dirent<string>[] | undefined {
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw validation(
        `${relDir} must be a real directory, not a symlink or file`,
        `replace ${relDir} with a real directory`,
        { path: relDir },
      );
    }
    return readdirSync(dir, { withFileTypes: true });
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === "ENOENT") return undefined;
    if (cause instanceof LoreError) throw cause;
    if (code === "EACCES" || code === "EPERM") {
      throw new LoreError("denied", `cannot read ${relDir}`, `check filesystem permissions on ${relDir}`, {
        path: relDir,
        code,
      });
    }
    throw validation(`${relDir} could not be inspected`, `ensure ${relDir} is a readable directory`, {
      path: relDir,
      ...(code === undefined ? {} : { code }),
    });
  }
}

function readProfileFile(path: string, relPath: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === "EACCES" || code === "EPERM") {
      throw new LoreError("denied", `cannot read ${relPath}`, `check filesystem permissions on ${relPath}`, {
        path: relPath,
        code,
      });
    }
    throw validation(`${relPath} could not be read`, `ensure ${relPath} is a readable regular file`, {
      path: relPath,
      ...(code === undefined ? {} : { code }),
    });
  }
}

function parseProfileFile(raw: string, path: string): ProfileFile {
  let text = raw;
  while (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (cause) {
    throw validation(`${path} is not valid TOML${reason(cause)}`, `fix the TOML syntax in ${path}`, { path });
  }
  const result = ProfileFileSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const at = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw validation(
      `${path} does not match agent profile schema 1${at}: ${issue?.message ?? "invalid profile"}`,
      "remove unknown keys and supply the documented schema_version, name, description, kind, and profile fields",
      { path },
    );
  }
  return result.data;
}

function compileProfile(file: ProfileFile, stem: string, path: string): AgentProfile {
  if (!PROFILE_NAME.test(file.name)) {
    throw validation(`${path} has invalid profile name "${file.name}"`, "use lower-kebab names such as frontend-dev", {
      path,
      profile: file.name,
    });
  }
  if (file.name !== stem) {
    throw validation(
      `${path} declares name "${file.name}" but its filename stem is "${stem}"`,
      "make the profile name and filename stem identical",
      { path, profile: file.name },
    );
  }
  if (
    file.description.trim() === "" ||
    file.description !== file.description.trim() ||
    /[\r\n]/.test(file.description)
  ) {
    throw validation(
      `${path} description must be one non-empty trimmed line`,
      "use a concise single-line routing description",
      { path, profile: file.name },
    );
  }
  if (file.description.length > 300) {
    throw validation(`${path} description exceeds 300 characters`, "shorten the routing description", {
      path,
      profile: file.name,
    });
  }

  const pinned = parseReferences(file.pinned ?? [], path, "pinned");
  const sources = parseReferences(file.sources ?? [], path, "sources");
  assertNoReferenceOverlap(pinned, sources, path);
  const delegates = file.delegates ?? [];
  assertUniqueStrings(delegates, path, "delegates");
  for (const delegate of delegates) {
    if (!PROFILE_NAME.test(delegate)) {
      throw validation(`${path} has invalid delegate name "${delegate}"`, "use lower-kebab profile names", {
        path,
        profile: file.name,
      });
    }
  }

  if (file.kind === "specialist") {
    if (pinned.length + sources.length === 0) {
      throw validation(
        `${path} specialist profile has no pinned or ranked source`,
        "declare at least one pinned or sources reference",
        { path, profile: file.name },
      );
    }
    if (delegates.length > 0) {
      throw validation(
        `${path} specialist profile cannot declare delegates`,
        'remove delegates or use kind = "orchestrator"',
        {
          path,
          profile: file.name,
        },
      );
    }
  } else if (delegates.length === 0) {
    throw validation(`${path} orchestrator profile has no delegates`, "declare at least one direct delegate", {
      path,
      profile: file.name,
    });
  }

  return {
    schemaVersion: 1,
    name: file.name,
    description: file.description,
    kind: file.kind,
    maxTokens: file.max_tokens ?? DEFAULT_AGENT_MAX_TOKENS,
    targets: compileTargets(file.targets),
    pinned,
    sources,
    delegates,
    path,
  };
}

/** Map the file's snake_case `[targets]` keys to the profile's camelCase targets, omitting absent keys. */
function compileTargets(targets: ProfileFile["targets"]): AgentProfileTargets {
  return {
    ...(targets?.policy_and_role === undefined ? {} : { policyAndRole: targets.policy_and_role }),
    ...(targets?.task_contract === undefined ? {} : { taskContract: targets.task_contract }),
    ...(targets?.task_evidence === undefined ? {} : { taskEvidence: targets.task_evidence }),
    ...(targets?.lore_subtotal === undefined ? {} : { loreSubtotal: targets.lore_subtotal }),
  };
}

function parseReferences(values: readonly string[], path: string, field: string): AgentProfileReference[] {
  const refs = values.map((value) => parseAgentReference(value, path, field));
  const seen = new Set<string>();
  for (const reference of refs) {
    if (seen.has(reference.normalized)) {
      throw validation(
        `${path} repeats ${field} reference "${reference.normalized}"`,
        "remove the duplicate reference",
        { path, reference: reference.normalized },
      );
    }
    seen.add(reference.normalized);
  }
  return refs;
}

function parseAgentReference(raw: string, path: string, field: string): AgentProfileReference {
  const value = raw.trim();
  if (value === "" || value !== raw || value.includes("\\")) {
    throw validation(
      `${path} has invalid ${field} reference "${raw}"`,
      "use a trimmed POSIX bundle concept id with an optional #heading-anchor",
      { path, reference: raw },
    );
  }
  const hash = value.indexOf("#");
  const conceptPart = hash === -1 ? value : value.slice(0, hash);
  const anchor = hash === -1 ? undefined : value.slice(hash + 1);
  if (
    conceptPart === "" ||
    conceptPart.startsWith("/") ||
    posix.isAbsolute(conceptPart) ||
    conceptPart.split("/").some((segment) => segment === "..") ||
    (hash !== -1 && (anchor === undefined || anchor === "" || anchor.includes("#")))
  ) {
    throw validation(
      `${path} has invalid ${field} reference "${raw}"`,
      "use a bundle-relative concept id with one optional non-empty #heading-anchor",
      { path, reference: raw },
    );
  }
  const conceptId = idFromPath(conceptPart);
  if (conceptId === "" || conceptId === ".") {
    throw validation(`${path} has invalid ${field} reference "${raw}"`, "name a concrete bundle concept", {
      path,
      reference: raw,
    });
  }
  const normalized = anchor === undefined ? conceptId : `${conceptId}#${anchor}`;
  return { raw, conceptId, ...(anchor === undefined ? {} : { anchor }), normalized };
}

function assertNoReferenceOverlap(
  pinned: readonly AgentProfileReference[],
  sources: readonly AgentProfileReference[],
  path: string,
): void {
  const all = [...pinned.map((ref) => ({ ref, tier: "pinned" })), ...sources.map((ref) => ({ ref, tier: "sources" }))];
  for (let i = 0; i < all.length; i++) {
    const left = all[i] as { ref: AgentProfileReference; tier: string };
    for (let j = i + 1; j < all.length; j++) {
      const right = all[j] as { ref: AgentProfileReference; tier: string };
      if (left.ref.conceptId !== right.ref.conceptId) continue;
      if (
        left.ref.normalized === right.ref.normalized ||
        left.ref.anchor === undefined ||
        right.ref.anchor === undefined
      ) {
        throw validation(
          `${path} has overlapping ${left.tier}/${right.tier} references "${left.ref.normalized}" and "${right.ref.normalized}"`,
          "keep a whole document or its sections in only one tier",
          { path, reference: right.ref.normalized },
        );
      }
    }
  }
}

function assertUniqueStrings(values: readonly string[], path: string, field: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw validation(`${path} repeats ${field} value "${value}"`, `remove the duplicate ${field} value`, {
        path,
        value,
      });
    }
    seen.add(value);
  }
}

function validateDelegateGraph(profiles: ReadonlyMap<string, AgentProfile>, agentProfilesDir: string): void {
  for (const profile of profiles.values()) {
    for (const delegate of profile.delegates) {
      if (delegate === profile.name) {
        throw validation(`${profile.path} delegates to itself`, "remove the self-delegate edge", {
          path: profile.path,
          profile: profile.name,
        });
      }
      if (!profiles.has(delegate)) {
        throw validation(
          `${profile.path} delegates to missing profile "${delegate}"`,
          `add ${agentProfilesDir}/${delegate}.toml or remove the delegate`,
          { path: profile.path, profile: profile.name, delegate },
        );
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      const start = path.indexOf(name);
      const cycle = [...path.slice(start), name];
      const profile = profiles.get(name) as AgentProfile;
      throw validation(
        `agent delegate cycle: ${cycle.join(" -> ")}`,
        "remove at least one delegate edge so the profile graph is acyclic",
        { path: profile.path, cycle },
      );
    }
    visiting.add(name);
    path.push(name);
    const profile = profiles.get(name) as AgentProfile;
    for (const delegate of profile.delegates) visit(delegate);
    path.pop();
    visiting.delete(name);
    visited.add(name);
  };
  for (const name of profiles.keys()) visit(name);
}

/**
 * One heading in a concept body, in document order, with the GitHub-compatible slug the slugger
 * assigns it. Nested headings — inside a blockquote, a list item or a footnote — are included:
 * DEC-22 (accepted 2026-09-29, option A) rules that a nested heading IS a valid anchor target, so
 * the enumeration is every heading the walk sees, not only the top-level ones.
 */
export interface AnchoredHeading {
  readonly heading: Heading;
  readonly slug: string;
  /**
   * The nearest non-heading container (a blockquote or list item — what plain `fromMarkdown`,
   * with no micromark extensions, puts a heading inside) the heading sits in, or `undefined` when
   * the heading is top-level. Compared by IDENTITY, never by offsets:
   * when a container is the last child of another (a blockquote ending a list item), their end
   * offsets coincide, so an offset comparison called a heading in the inner container a sibling of
   * one in the outer and silently truncated the outer heading's region (LCLI-647 review F1).
   */
  readonly container?: Nodes;
  /**
   * End offset of {@link container}, when it carries positions. A nested heading's section cannot
   * outlive its container (LCLI-647): its region stops there, and it stops parenting headings that
   * begin after the container ends.
   */
  readonly scopeEnd?: number;
}

/**
 * Every heading in a concept body, in document order, with its slug — the ONE slug sequence
 * {@link headingSlugs} (the validator) and `regionForReference` in `agent-context.ts` (the
 * renderer) both read.
 *
 * Sharing the enumeration is the repair, not a tidiness: they used to walk differently — the
 * validator every mdast node, the renderer top-level children only — so a heading nested in a
 * blockquote or list item validated and then threw `validated heading disappeared` out of
 * `lore agent context` as an uncaught exit 1 with empty stdout (LCLI-642 review F1, LCLI-647).
 * One walk and one slugger means a slug cannot exist for one reader and not the other.
 *
 * Iterative rather than recursive for the same reason `walkMdast` is: document depth is input, and
 * a recursive walk would turn a pathological document into a stack overflow.
 */
export function anchoredHeadings(body: string): readonly AnchoredHeading[] {
  const slugger = new GithubSlugger();
  const headings: AnchoredHeading[] = [];
  const stack: Array<{ node: Nodes; container: Nodes | undefined }> = [
    { node: fromMarkdown(body), container: undefined },
  ];
  while (stack.length > 0) {
    const { node, container } = stack.pop() as { node: Nodes; container: Nodes | undefined };
    if (node.type === "heading") {
      const scopeEnd = container === undefined ? undefined : nodeEndOffset(container);
      headings.push({
        heading: node,
        slug: slugger.slug(nodeText(node)),
        ...(container === undefined ? {} : { container }),
        ...(scopeEnd === undefined ? {} : { scopeEnd }),
      });
    }
    if ("children" in node) {
      const childContainer = node.type === "root" || node.type === "heading" ? container : node;
      for (let index = node.children.length - 1; index >= 0; index--) {
        const child = node.children[index];
        if (child !== undefined) stack.push({ node: child, container: childContainer });
      }
    }
  }
  return headings;
}

/** The end offset of a node's source range, or `undefined` when the parser recorded no position. */
function nodeEndOffset(node: Nodes): number | undefined {
  return node.position?.end.offset;
}

/** Every GitHub-compatible heading slug in a concept body; shared by workspace reference expansion. */
export function headingSlugs(body: string): ReadonlySet<string> {
  return new Set(anchoredHeadings(body).map((entry) => entry.slug));
}

function reason(cause: unknown): string {
  return cause instanceof Error && cause.message.trim() !== "" ? `: ${cause.message.trim()}` : "";
}

function validation(message: string, hint: string, input: Record<string, unknown>): LoreError {
  return new LoreError("validation", message, hint, input);
}
