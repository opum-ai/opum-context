/**
 * core/manifest.ts — the machine-readable capability manifest `lore help --json`
 * serves (cli-surface §help; cli-contract §2/§7).
 *
 * A single, self-contained registry describing every **shipped** command — its
 * name, one-line summary, positional signature, flags, `--json` availability,
 * success envelope `kind`, the exit codes it can return, and runnable examples —
 * so an agent learns the whole CLI surface in one read instead of parsing prose.
 * Content is code-resident and root-independent (no bundle load, no config), so
 * the command layer needs no `root`.
 *
 * ## Exit codes are DERIVED from seams, not hand-listed
 *
 * `lore`'s exit codes are produced by a handful of shared "seam" helpers, and a
 * command inherits the full code set of every seam its `runX` call chain reaches
 * (verified against the real call chains — hand-listing per command drifted).
 * Each command therefore declares the seams it touches and its codes are computed
 * by {@link exitCodesFor} from one authoritative seam → code map ({@link SEAM_CODES}):
 *
 *   - `bundle`  (loadBundle)                    → 3 not_found, 4 denied, 6 validation
 *   - `read`    (readSource / path stat)        → 3 not_found, 4 denied
 *   - `profile` (loadProfile)                   → 6 validation (malformed profile)
 *   - `write`   (fswrite: ensureDir/create/…)   → 4 denied, 5 conflict
 *   - `backlog` (the Backlog adapter)           → 3 not_found, 6 validation/drift
 *   - `git`     (git log / commit seams)        → 6 drift
 *
 * plus `0` (success) and the universal `2` (usage, from Commander parsing)
 * on every command, and any command-specific `extra` code that is the command's own
 * logic rather than an I/O seam — a `not_found` for an unknown `instructions` topic,
 * or a gate/validation return (`validate`/`check`/`new`/`agents` all pass their
 * principal `6` as `extra` so it survives a seam refactor, not left to a coincidental
 * seam `6`). `1`
 * (uncaught) is a global-only condition (cli-contract §5.1) and is never listed
 * per command; the full taxonomy is in {@link Manifest.exitCodes}, sourced from
 * `errors.ts` so it cannot drift. `test/help.test.ts` pins each command's derived
 * `exitCodes` to a golden list transcribed from the call-chain trace, so a seam
 * mis-declaration fails CI.
 *
 * The name+summary pairs are kept byte-identical to `core/agent-bridge.ts`'s
 * `LORE_COMMANDS` (which the generated SKILL.md uses) — guarded by a test, not a
 * runtime import, so the two agent catalogs can't drift while the live CLI stays
 * decoupled from the SKILL generator. `--json` availability is universal, carried
 * per entry so a single entry is self-describing. Every entry is a real `cli.ts`
 * handler (never an aspirational `scaffold`), pinned to the handler registry
 * in both directions by the lockstep test.
 */

import { EXIT_CODES, EXIT_OK, EXIT_UNCAUGHT } from "../errors";
import { KIND_SCHEMA_VERSIONS, SCHEMA_VERSION } from "../output";
import { inStartedName, startedName } from "./command-name";
import { JIRA_SUPPORT_END_SENTENCE } from "./jira-support";
import { LEGACY_ONLY_COMMANDS, LEGACY_VERB_TARGETS } from "./legacy-alias";
import { PROJECTION_SCHEMA_VERSION } from "./projection";

/** The canonical Tasks command token in static text, outside identifiers and paths. */
const TASKS_TOKEN = /(^|[^\w@./:_-])opum-tasks(?![\w@-])(?!\/)(?!\.\w)/g;

/**
 * Render one static command text in the names this run was started under (OCTX-958):
 * `opum-context` becomes the started name through `command-name.ts`, and a printed
 * Tasks command is `opum-tasks`, or `quest` when the run was started as `lore`.
 */
function renderCommandText(text: string): string {
  const context = inStartedName(text);
  if (startedName() !== "lore") return context;
  return context.replace(
    TASKS_TOKEN,
    (whole: string, lead: string) => `${lead}quest${whole.slice(lead.length + "opum-tasks".length)}`,
  );
}

/** One manifest flag with its text rendered in the started names. */
function renderFlag(flag: ManifestFlag): ManifestFlag {
  const summary = renderCommandText(flag.summary);
  return summary === flag.summary ? flag : { ...flag, summary };
}

/** One manifest command with its text fields rendered in the started names; machine fields stay unchanged. */
function renderCommand(command: ManifestCommand): ManifestCommand {
  const summary = renderCommandText(command.summary);
  const examples = command.examples.map(renderCommandText);
  const flags = command.flags.map(renderFlag);
  const examplesChanged = examples.some((example, index) => example !== command.examples[index]);
  const flagsChanged = flags.some((flag, index) => flag !== command.flags[index]);
  if (summary === command.summary && !examplesChanged && !flagsChanged) return command;
  return {
    ...command,
    summary,
    flags: flagsChanged ? flags : command.flags,
    examples: examplesChanged ? examples : command.examples,
  };
}

/** One flag in the manifest: the bare name (no leading `--`), whether it takes a value, and a one-liner. */
export interface ManifestFlag {
  /** The flag name without the leading `--` (e.g. `dry-run`). */
  readonly name: string;
  /** A short alias without the leading `-` (e.g. `v` for `--version`), when the flag has one. */
  readonly alias?: string;
  /** Whether the flag consumes a following value (`--type <T>`) vs. a boolean switch (`--strict`). */
  readonly takesValue: boolean;
  /**
   * `true` when the flag's value is OPTIONAL — `--across-refs` alone selects the open-pull-request
   * population, `--across-refs <ref>` names one ref (LCLI-652). Only meaningful with
   * {@link ManifestFlag.takesValue}: renders as `[value]`, and an agent reading the manifest can
   * tell a flag that MAY be given a value from one that must or cannot.
   *
   * Absent on every other flag, which keeps the field additive in the same way `required?` and
   * `kind?` are: a consumer that does not know it reads exactly what it read before.
   */
  readonly optionalValue?: boolean;
  /** Whether the flag may be repeated to accumulate values (`--tag a --tag b`). */
  readonly repeatable?: boolean;
  /**
   * `true` when the command REFUSES to run without this flag — `lore impact` exits 2 with
   * `--direction is required` rather than defaulting (LCLI-479). Absent (not `false`) on an
   * ordinary optional flag, which is what keeps this additive: a consumer that does not know the
   * field reads exactly what it read before.
   *
   * It exists because the manifest is a MACHINE contract — it is what an agent enumerates to
   * construct a valid invocation without reading this source. With no way to express requiredness,
   * every flag rendered as optional, so an agent built `lore impact <id> --kind task` from a
   * faithful reading of the manifest and got exit 2. The contract was not wrong; it was SILENT,
   * and silence parses as "optional". Same defect shape as the undeclared `--version` envelope
   * {@link ManifestFlag.kind} was added for (LCLI-366), and fixed the same additive way.
   *
   * Only ABSOLUTE requirements belong here. A CONDITIONAL one — `--force requires --out`
   * (`src/commands/agent.ts`), `--repository requires --workspace` (`src/commands/args.ts`),
   * `--from`/`--to` supplied together and `--workspace` requiring a snapshot selector
   * (`src/commands/explorer.ts`) — is not expressible as a boolean and is deliberately NOT marked;
   * see the LCLI-479 record for why widening the field to carry them was refused rather than
   * overlooked. `test/help.test.ts`'s required-flag lockstep guard holds this honest in both
   * directions: a marked flag must actually be refused when absent, and a command's marked set must
   * be COMPLETE, so a flag that silently becomes required fails the suite.
   */
  readonly required?: boolean;
  /** One-line description of what the flag does. */
  readonly summary: string;
  /**
   * The `--json` envelope `kind` this flag produces, when the flag itself terminates the run with
   * an envelope rather than modifying a command's behaviour (LCLI-366). BOTH meta flags do this:
   * `lore --version --json` emits `{kind: "version"}` and `lore --help --json` emits
   * `{kind: "help"}`. (`cli.ts` emitted both from the start; the second was undeclared here until
   * LCLI-677, which needed `globalFlags[].kind` to be complete for the §2.1 registry to equal it.)
   *
   * Optional and absent on every ordinary flag, which is what keeps this additive — a consumer that
   * does not know the field is unaffected. It exists because the alternative models are both worse.
   * Inventing a `version` COMMAND would put a name in `commands[]` that `cli.ts` does not dispatch
   * and no user can type, so the manifest would describe a CLI that does not exist. Leaving it
   * undeclared, which is what shipped through 0.3.5, means an agent enumerating the manifest to
   * discover emittable kinds never learns `version` exists — the registry-vs-runtime mismatch this
   * field closes, and the same defect as LCLI-350 here and QCLI-151 in Quest.
   *
   * A consumer collecting every kind this CLI can emit must therefore read `commands[].kind`,
   * `commands[].resultKinds`, AND `globalFlags[].kind`.
   */
  readonly kind?: string;
}

/** One command in the manifest: everything an agent needs to invoke it correctly. */
export interface ManifestCommand {
  /** The subcommand token, exactly as Commander and `cli.ts` dispatch it. */
  readonly name: string;
  /** One-line description of what the command does (kept in sync with `LORE_COMMANDS`). */
  readonly summary: string;
  /** The positional-argument signature (e.g. `<id> <taskId…>`), or `""` when the command takes none. */
  readonly args: string;
  /** The command's own flags (global `--json`/`--plain` are in {@link Manifest.globalFlags}, not repeated here). */
  readonly flags: readonly ManifestFlag[];
  /** Whether the command supports the `--json` envelope. Universal today, carried per command so an entry is self-describing. */
  readonly json: boolean;
  /**
   * The `kind` of the command's `--json` success envelope (cli-contract §2.1),
   * matching the live `kind:` literal. Kinds are stable dotted
   * `command.payload` identifiers; a value change is consumer-visible and must
   * be handled as a documented, ratified contract migration rather than a
   * silent alias.
   */
  readonly kind: string;
  /** Every success-envelope kind when a command's explicit operation selects one of several result shapes. */
  readonly resultKinds?: readonly string[];
  /** The exit codes this command can return, derived from its seams (see the module docstring); `1` (uncaught) is global-only. */
  readonly exitCodes: readonly number[];
  /** One or more runnable invocations. */
  readonly examples: readonly string[];
}

/** The whole capability manifest: the contract version, the global exit-code taxonomy, the global flags, and every command. */
export interface Manifest {
  /**
   * The `--json` envelope/contract version (cli-contract §7): the version every success envelope
   * carries unless {@link kindSchemaVersions} names its `kind`.
   */
  readonly schemaVersion: number;
  /**
   * Per-`kind` `schemaVersion` overrides — a breaking change scoped to one `kind` (cli-contract
   * §7.1). A `kind` absent here carries {@link schemaVersion}. Added LCLI-575 (additive).
   */
  readonly kindSchemaVersions: Readonly<Record<string, number>>;
  /** The semantic exit-code taxonomy: name → code, sourced from `errors.ts` so it cannot drift. */
  readonly exitCodes: Readonly<Record<string, number>>;
  /** The flags accepted in supported positions on every command (resolved by Commander, not the handler). */
  readonly globalFlags: readonly ManifestFlag[];
  /** Every shipped command, in `cli.ts` handler-registry order. */
  readonly commands: readonly ManifestCommand[];
  /**
   * A capability other programs can recognise without the version number: `settings: "fixed"` says
   * Context's questions to git run with fixed settings (`migrate` and the `backlog/` commit keep
   * the project's content filters) (OCTX-1008). Additive.
   */
  readonly git: { readonly settings: "fixed" };
}

/** A shared error "seam" a command's call chain can reach; each maps to a fixed set of exit codes. */
type Seam = "bundle" | "read" | "profile" | "write" | "backlog" | "git";

/** The non-zero exit codes each seam can produce (verified against the real call chains; see the module docstring). */
const SEAM_CODES: Readonly<Record<Seam, readonly number[]>> = {
  bundle: [3, 4, 6], // loadBundle: not_found/denied (unreadable root), validation (malformed concept)
  read: [3, 4], // readSource / path stat: not_found, denied
  profile: [6], // loadProfile: validation (malformed .lore/profile.toml)
  write: [4, 5], // fswrite: denied (EACCES/EPERM), conflict (EEXIST/ENOTDIR/EISDIR)
  backlog: [3, 6], // Backlog adapter: not_found (binary/task missing), validation/drift
  git: [6], // git log / commit seams: drift
};

/**
 * Derive a command's sorted exit-code set from the seams it reaches: `0` (success)
 * and `2` (usage) are universal, each seam contributes {@link SEAM_CODES}, and
 * `extra` carries any command-specific code that reaches no filesystem seam.
 */
function exitCodesFor(seams: readonly Seam[], extra: readonly number[] = []): readonly number[] {
  const codes = new Set<number>([EXIT_OK, EXIT_CODES.usage, ...extra]);
  for (const seam of seams) {
    for (const code of SEAM_CODES[seam]) {
      codes.add(code);
    }
  }
  return [...codes].sort((a, b) => a - b);
}

/**
 * Recursively `Object.freeze`s an array/object graph — the container itself plus
 * every nested array/object it holds — so no level of the structure can be
 * mutated after construction (a mutation attempt throws in strict-mode JS/TS,
 * the module default, instead of silently corrupting the shared singleton).
 * Mirrors the codebase's own `Object.freeze` convention (YAML_LOAD_OPTIONS /
 * YAML_DUMP_OPTIONS in core/concept.ts, L124/L138) extended to nested structures,
 * since the manifest's `readonly` TS modifiers are compile-time-only and don't
 * stop an `as any`/plain-JS caller from mutating the singleton in place.
 */
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value) as T;
  }
  return value;
}

/** The four global flags Commander resolves for every invocation (cli-contract §1). */
const GLOBAL_FLAGS: readonly ManifestFlag[] = deepFreeze([
  {
    name: "json",
    takesValue: false,
    summary: "Machine-readable JSON output (the {schemaVersion, kind, data} envelope)",
  },
  {
    name: "plain",
    takesValue: false,
    summary:
      "Unstyled text output (auto-selected when stdout is piped); `read` prints the body verbatim, control sequences included",
  },
  { name: "version", alias: "v", takesValue: false, summary: "Print the version and exit", kind: "version" },
  // LCLI-677: `help` carries a `kind` too, so the manifest's declared set (commands[].kind ∪
  // commands[].resultKinds ∪ globalFlags[].kind) and the cli-contract §2.1 registry can be asserted
  // EQUAL — both meta envelopes are declared here, and the guard no longer has to skip that row.
  { name: "help", alias: "h", takesValue: false, summary: "Show help and exit", kind: "help" },
]);

/**
 * Every shipped command, in `cli.ts` handler-registry order. Flags, `kind` values, and the
 * seam declarations behind `exitCodes` are transcribed from live source
 * (`commands/*.ts` call chains and `kind:` literals); summaries are kept identical
 * to `LORE_COMMANDS` (guarded by a test). The seam list passed to
 * {@link exitCodesFor} is the exit-code rationale — no hand-listed code needs a comment.
 */
const LORE_MANIFEST: readonly ManifestCommand[] = deepFreeze([
  {
    name: "backlog",
    summary: "Adopt Backlog knowledge records through a digest-guarded migration lifecycle",
    args: "adopt <preview|apply|status|rollback>",
    flags: [
      { name: "manifest", takesValue: true, summary: "Repository-relative adoption source manifest" },
      { name: "approval-digest", takesValue: true, summary: "Exact digest returned by preview" },
      { name: "migration", takesValue: true, summary: "Explicit migration identity" },
    ],
    json: true,
    kind: "backlog.adoption.preview",
    resultKinds: [
      "backlog.adoption.preview",
      "backlog.adoption.apply",
      "backlog.adoption.status",
      "backlog.adoption.rollback",
    ],
    exitCodes: exitCodesFor(["read", "write"], [6]),
    examples: [
      "opum-context backlog adopt preview --manifest adoption.json",
      "opum-context backlog adopt status --migration <identity>",
    ],
  },
  {
    name: "init",
    summary: "Scaffold an OKF bundle; a bare TTY run also wizards the agent bridge/scaffolds/tracker setup",
    args: "",
    flags: [
      {
        name: "yes",
        takesValue: false,
        summary: "Skip the interactive wizard even on a TTY; use flag defaults (alias: --non-interactive)",
      },
      { name: "non-interactive", takesValue: false, summary: "Alias for --yes" },
      { name: "agents", takesValue: false, summary: "Alias for --claude" },
      { name: "claude", takesValue: false, summary: "Set up the Claude Code bridge (SKILL.md + CLAUDE.md)" },
      { name: "codex", takesValue: false, summary: "Set up the Codex bridge (SKILL.md + AGENTS.md)" },
      { name: "hermes", takesValue: false, summary: "Set up project-local Hermes context (.hermes.md)" },
      {
        name: "antigravity",
        takesValue: false,
        summary: "Set up project-local Antigravity/Gemini CLI context (GEMINI.md)",
      },
      {
        name: "tracker",
        takesValue: true,
        summary: "Select the task tracker backend without prompting (quest|backlog|none); jira is accepted until 1.1.0",
      },
      {
        name: "migrate-backlog",
        takesValue: false,
        summary: "Preview and apply Quest's digest-approved Backlog migration before selecting Quest",
      },
      {
        name: "keep-backlog-tasks",
        takesValue: false,
        summary: "Select Quest and deliberately leave an existing Backlog.md project in place",
      },
      {
        name: "preserve-source-ids",
        takesValue: false,
        summary:
          "With --migrate-backlog: keep each task's own Backlog id instead of Quest's positional renumbering, avoiding the alias collision a dotted-subtask flattening can otherwise hit; requires --source-family",
      },
      {
        name: "source-family",
        takesValue: true,
        summary:
          "The id family to import when --preserve-source-ids is set (e.g. LCLI, when a Backlog holds more than one)",
      },
      {
        name: "remove-backlog",
        takesValue: false,
        summary:
          "After a successful --migrate-backlog: DELETE backlog/ from the working tree, keeping a verified gitignored zip in .lore/archive/ (refused unless git already tracks backlog/ clean)",
      },
      {
        name: "no-remove-backlog",
        takesValue: false,
        summary: "After a successful --migrate-backlog: keep backlog/ on disk, explicitly and without a notice",
      },
      {
        name: "adopt-manifest",
        takesValue: true,
        summary: "Coordinate a knowledge-adoption manifest with --migrate-backlog as one cutover",
      },
      {
        name: "approval-digest",
        takesValue: true,
        summary: "Adoption preview approval digest binding the --adopt-manifest cutover leg",
      },
      {
        name: "scaffold",
        takesValue: true,
        repeatable: true,
        summary: "Also scaffold a downstream doc consumer (mkdocs|docusaurus|obsidian)",
      },
      {
        name: "obsidian",
        takesValue: false,
        summary: "Also scaffold an Obsidian vault config (shorthand for --scaffold obsidian)",
      },
      {
        name: "check-tracker",
        takesValue: false,
        summary: "Check the selected tracker's coupling even with no other flag",
      },
      { name: "no-tracker", takesValue: false, summary: "Skip the tracker-coupling capability check entirely" },
      { name: "check-backlog", takesValue: false, summary: "Alias for --check-tracker" },
      { name: "no-backlog", takesValue: false, summary: "Alias for --no-tracker" },
      {
        name: "allow-no-git",
        takesValue: false,
        summary: "Scaffold a docs-only bundle outside a git worktree (opum-context sync and opum-tasks init need git)",
      },
      {
        name: "install-tracker",
        takesValue: false,
        summary: "Install the selected tracker's package when its binary is missing",
      },
      { name: "no-install-tracker", takesValue: false, summary: "Never install a missing tracker binary" },
      {
        name: "jira-profile",
        takesValue: true,
        summary: `jira-cli credential profile to record for --tracker jira (never a credential). ${JIRA_SUPPORT_END_SENTENCE}`,
      },
      {
        name: "jira-project",
        takesValue: true,
        summary: `Jira project key to validate and record for --tracker jira. ${JIRA_SUPPORT_END_SENTENCE}`,
      },
      {
        name: "skill-source",
        takesValue: true,
        summary:
          "Where .claude/skills/lore/SKILL.md comes from (repo|plugin); 'plugin' opts into the opum-lore marketplace plugin owning it",
      },
    ],
    json: true,
    kind: "init.result",
    // The backlog-coupling check is ADVISORY ONLY (LORE-260): a missing/incapable `backlog` becomes
    // a stderr warning plus a `backlog: {capable: false}` field, never a thrown error — so no
    // `backlog` seam code is added here despite `runInit` calling `adapter.probe()`.
    exitCodes: exitCodesFor(["profile", "write"]),
    examples: [
      "opum-context init",
      "opum-tasks init && opum-context init --tracker quest --migrate-backlog",
      "opum-context init --tracker quest",
      "opum-context init --tracker none",
      "opum-context init --hermes",
      "opum-context init --claude --codex",
      "opum-context init --yes --scaffold mkdocs",
      "opum-context init --allow-no-git",
    ],
  },
  {
    // The summary names no directory on purpose: this manifest is the source of the generated
    // skill, which no longer carries a data-directory path (OCTX-834 / DEC-317 (a10)). The paths
    // themselves are named by the command's own report and by the write refusals that send a user
    // here.
    name: "migrate",
    summary:
      "Move a repository's legacy data directory to the current one, rewriting every $schema path and managed instruction block",
    args: "",
    flags: [{ name: "dry-run", takesValue: false, summary: "Print the plan and write nothing" }],
    json: true,
    kind: "context.migrated",
    exitCodes: exitCodesFor(["read", "write", "git"], [5]),
    examples: ["opum-context migrate --dry-run", "opum-context migrate"],
  },
  {
    name: "new",
    summary: "Scaffold a typed concept from a template (rejects an unknown type under strict_types)",
    args: '<type> "<title>"',
    flags: [
      { name: "var", takesValue: true, repeatable: true, summary: "Fill a `{{k}}` template placeholder (k=v)" },
      { name: "template", takesValue: true, summary: "Template name under .lore/templates/" },
      { name: "summary", takesValue: true, summary: "One-sentence concept summary" },
      { name: "tags", takesValue: true, summary: "Comma-separated frontmatter tags" },
      { name: "out", takesValue: true, summary: "Override the output path" },
    ],
    json: true,
    kind: "new.result",
    // extra 6 = an unfilled template placeholder / serialize-time validation (template.ts:263) —
    // new's own validation, modeled explicitly rather than left to the coincidental profile 6.
    exitCodes: exitCodesFor(["profile", "read", "write"], [6]),
    examples: [
      'opum-context new story "Bulk archive completed orders"',
      'opum-context new adr "Use soft deletes" --tags retention,orders  # -> docs/adr/NNNN-use-soft-deletes.md, auto-numbered to the next unused NNNN- prefix',
    ],
  },
  {
    name: "validate",
    summary:
      "Check concept files against OKF + the Opum Context profile (per-file); strict_types escalates an unknown type",
    args: "[paths…]",
    flags: [
      { name: "type", takesValue: true, summary: "Limit the report to one concept type" },
      { name: "strict", takesValue: false, summary: "Treat warnings as errors for the exit code" },
    ],
    json: true,
    kind: "validate.report",
    // extra 6 = the validation gate RETURN (validate.ts:81) — validate's principal failure, modeled
    // explicitly so it survives a profile-seam refactor; a malformed profile also throws 6.
    exitCodes: exitCodesFor(["profile", "read"], [6]),
    examples: ["opum-context validate", "opum-context validate --type ADR --strict"],
  },
  {
    name: "check",
    summary:
      "Validate links/anchors + reconciliation/committed-schema drift across the bundle (CI gate); strict_types escalates an unknown type",
    args: "[paths…]",
    flags: [
      { name: "strict", takesValue: false, summary: "Treat warnings as failures for the exit code" },
      { name: "external", takesValue: false, summary: "Also probe external-URL liveness (advisory; never gates)" },
      {
        name: "as-of",
        takesValue: true,
        summary: "Pin date-sensitive checks to a date or a date-time with an offset (default: HEAD commit date)",
      },
    ],
    json: true,
    kind: "check.report",
    // extra 6 = the drift/link gate RETURN (`exitFor` in commands/check.ts) — check's principal
    // failure, modeled explicitly rather than left to the coincidental adapter 6. extra 7 = the
    // indeterminate gate return (LCLI-565): an unattributable committed schema, never a prune.
    exitCodes: exitCodesFor(["read", "backlog"], [6, 7]),
    examples: [
      "opum-context check",
      "opum-context check --as-of 2026-08-13",
      "opum-context check --as-of 2026-08-13T12:00:00Z",
      "opum-context check --external",
    ],
  },
  {
    name: "replace",
    summary: "Find-and-replace across the bundle, skipping managed regions",
    args: '"<find>" "<replace>"',
    flags: [
      { name: "regex", takesValue: false, summary: "Treat <find> as a regular expression" },
      { name: "in", takesValue: true, repeatable: true, summary: "Scope to a glob (default: whole bundle)" },
      { name: "dry-run", takesValue: false, summary: "Report matches, write nothing" },
    ],
    json: true,
    kind: "replace.result",
    // No `bundle`/`profile` seam: replace rewrites raw bytes and never parses frontmatter, so no validation(6).
    exitCodes: exitCodesFor(["read", "write"]),
    examples: ['opum-context replace "soft delete" "soft-delete" --in "docs/stories/**"'],
  },
  {
    name: "rename",
    summary: "Move a concept and repoint every inbound link + ref",
    args: "<oldId> <newId>",
    flags: [{ name: "dry-run", takesValue: false, summary: "Report rewrites, move nothing" }],
    json: true,
    kind: "rename.result",
    exitCodes: exitCodesFor(["bundle", "write", "backlog"]),
    examples: ["opum-context rename stories/bulk-archive-orders stories/order-archival"],
  },
  {
    name: "supersede",
    summary: "Mark a concept superseded by another, wiring both ways",
    args: "<oldId> <newId>",
    flags: [
      { name: "rewrite-links", takesValue: false, summary: "Repoint inbound links to the successor" },
      { name: "dry-run", takesValue: false, summary: "Report the changes, write nothing" },
    ],
    json: true,
    kind: "supersede.result",
    exitCodes: exitCodesFor(["bundle", "profile", "write"]),
    examples: ["opum-context supersede adr/0007-old-decision adr/0012-new-decision --rewrite-links"],
  },
  {
    name: "link",
    summary: "Add task ids to a concept's tasks: + the doc: back-ref, or a decision id to its decisions:",
    args: "<id> <taskId…>",
    flags: [
      { name: "no-back-ref", takesValue: false, summary: "Skip the doc: label write to the task" },
      {
        name: "decision",
        takesValue: true,
        repeatable: true,
        summary: "Link a decision id instead of task ids, as <repo>:DEC-N (doc-side only, no back-reference)",
      },
      {
        name: "repo",
        takesValue: true,
        summary: "The repository qualifier for a bare decision id; always wins. Defaults to the origin remote's name",
      },
    ],
    json: true,
    kind: "link.result",
    exitCodes: exitCodesFor(["bundle", "profile", "write", "backlog"]),
    examples: [
      "opum-context link stories/bulk-archive-orders task-42 task-57",
      "opum-context link adr/0012-new-decision --decision DEC-192",
    ],
  },
  {
    name: "unlink",
    summary: "Remove task ids from a concept's tasks: + the doc: back-ref",
    args: "<id> <taskId…>",
    flags: [
      { name: "no-back-ref", takesValue: false, summary: "Leave the doc: label on the task" },
      { name: "allow-missing", takesValue: false, summary: "Tolerate <id> not resolving to a live concept" },
    ],
    json: true,
    kind: "unlink.result",
    exitCodes: exitCodesFor(["bundle", "profile", "write", "backlog"]),
    examples: [
      "opum-context unlink stories/bulk-archive-orders task-42",
      "opum-context unlink stories/bulk-archive-orders task-42 --allow-missing",
    ],
  },
  {
    name: "sync",
    summary:
      "Reconcile status + managed task blocks, regen index/log; commits tracker files on the Backlog backend only",
    args: "[paths…]",
    flags: [
      { name: "dry-run", takesValue: false, summary: "Report what would change, write nothing (docs/ or backlog/)" },
      { name: "no-index", takesValue: false, summary: "Skip index/log regeneration" },
      {
        name: "fail-on-drop",
        takesValue: false,
        // The opt-in fail-closed variant of the LCLI-485 drop warning (LCLI-492): a warning needs a
        // reader, and an unattended run has none. Rejects `--no-index` (nothing is regenerated, so
        // the guard could never fire) and exits `drift`/6 under `--dry-run` too.
        summary: "Refuse the run, before any write, if log regeneration would drop unrecognized lines",
      },
    ],
    json: true,
    kind: "sync.result",
    exitCodes: exitCodesFor(["bundle", "profile", "read", "write", "backlog", "git"]),
    examples: [
      "opum-context sync",
      "opum-context sync --dry-run",
      "opum-context sync --fail-on-drop",
      "opum-context sync --dry-run --fail-on-drop",
    ],
  },
  {
    name: "rollup",
    summary: "Show the live status rollup for a concept's linked tasks",
    args: "<id>",
    flags: [{ name: "status", takesValue: true, summary: "Filter the rollup to one Backlog status" }],
    json: true,
    kind: "tasks.rollup",
    exitCodes: exitCodesFor(["bundle", "backlog"]),
    examples: [
      "opum-context rollup stories/bulk-archive-orders",
      'opum-context rollup stories/bulk-archive-orders --status "In Progress"',
    ],
  },
  {
    name: "orphans",
    summary: "Report tasks with no owning doc + docs whose linked task vanished",
    args: "",
    flags: [
      { name: "tasks-only", takesValue: false, summary: "Report only tasks with no owning doc" },
      { name: "docs-only", takesValue: false, summary: "Report only docs whose linked task vanished" },
      { name: "limit", takesValue: true, summary: "Cap each section's rows (default 20)" },
    ],
    json: true,
    kind: "orphans.report",
    // Same seams as `tasks`: bundle (loadBundle) + backlog (listTasks snapshot). A report, not a gate
    // (always exit 0 on success), so no `extra` gate-return code.
    exitCodes: exitCodesFor(["bundle", "backlog"]),
    examples: ["opum-context orphans", "opum-context orphans --tasks-only"],
  },
  {
    name: "schema",
    summary:
      "Export the profile's editor JSON schemas (the fix for `opum-context check`'s schema-drift; commit the result)",
    args: "export",
    flags: [
      { name: "out", takesValue: true, summary: "Output directory (default .lore/schemas/)" },
      { name: "type", takesValue: true, summary: "Export one type's schema" },
    ],
    json: true,
    kind: "schema.result",
    // No read seam / no id lookup → no not_found(3).
    exitCodes: exitCodesFor(["profile", "write"]),
    examples: ["opum-context schema export"],
  },
  {
    name: "types",
    summary: "Print the active profile's declared type vocabulary — fields, requiredness, sections",
    args: "",
    flags: [{ name: "type", takesValue: true, summary: "Scope the report to one declared type" }],
    json: true,
    kind: "types.report",
    // Read-only profile introspection: no bundle/read/write/backlog/git seam. `--type` resolution
    // reuses `schema export`'s own usage(2) diagnostic for an unknown value — no command-specific extra.
    exitCodes: exitCodesFor(["profile"]),
    examples: ["opum-context types", "opum-context types --type Story"],
  },
  {
    name: "scaffold",
    summary: "Generate a downstream docs consumer's config additively, rewriting nothing",
    args: "<target>",
    flags: [{ name: "force", takesValue: false, summary: "Overwrite an existing generated config" }],
    json: true,
    kind: "scaffold.result",
    // An unknown/not-yet-implemented target is the universal usage(2); no command-specific extra.
    exitCodes: exitCodesFor(["profile", "write"]),
    examples: ["opum-context scaffold mkdocs", "opum-context scaffold mkdocs --force"],
  },
  {
    name: "graph",
    summary: "Emit the bundle's cross-link graph as json or dot",
    args: "[<id>]",
    flags: [
      { name: "dot", takesValue: false, summary: "Emit Graphviz DOT (mutually exclusive with --json)" },
      { name: "depth", takesValue: true, summary: "Bound the subgraph radius" },
      {
        name: "proof-only",
        takesValue: false,
        summary: "Show only proof-bearing relations (excludes plain links and alternatives)",
      },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
    ],
    json: true,
    kind: "graph.export",
    exitCodes: exitCodesFor(["bundle"]),
    examples: ["opum-context graph", "opum-context graph stories/bulk-archive-orders --dot"],
  },
  {
    name: "path",
    summary: "Find bounded paths across exact authored concept and task edges",
    args: "<from> <to>",
    flags: [
      {
        name: "from-kind",
        takesValue: true,
        required: true,
        summary: "Typed origin: concept or task",
      },
      {
        name: "to-kind",
        takesValue: true,
        required: true,
        summary: "Typed destination: concept or task",
      },
      {
        name: "direction",
        takesValue: true,
        required: true,
        summary: "Traversal direction: outbound, inbound, or either",
      },
      {
        name: "edge",
        takesValue: true,
        repeatable: true,
        summary: "Allow one authored edge kind",
      },
      {
        name: "proof-only",
        takesValue: false,
        summary: "Restrict to proof-bearing relations (excludes plain links and alternatives)",
      },
      {
        name: "max-depth",
        takesValue: true,
        summary: "Maximum traversal depth (default 4, max 16)",
      },
      {
        name: "limit",
        takesValue: true,
        summary: "Maximum paths (default 20, max 100)",
      },
      {
        name: "workspace",
        takesValue: true,
        summary: "Select an explicit workspace manifest",
      },
      {
        name: "repository",
        takesValue: true,
        repeatable: true,
        summary: "Select a workspace member",
      },
    ],
    json: true,
    kind: "path.result",
    exitCodes: exitCodesFor(["bundle", "backlog"]),
    examples: ["opum-context path stories/orders LCLI-123 --from-kind concept --to-kind task --direction outbound"],
  },
  {
    name: "impact",
    summary: "Expand bounded impact across exact authored concept and task edges",
    args: "<id>",
    flags: [
      {
        name: "kind",
        takesValue: true,
        required: true,
        summary: "Typed root: concept or task",
      },
      {
        name: "direction",
        takesValue: true,
        required: true,
        summary: "Traversal direction: outbound, inbound, or either",
      },
      {
        name: "edge",
        takesValue: true,
        repeatable: true,
        summary: "Allow one authored edge kind",
      },
      {
        name: "proof-only",
        takesValue: false,
        summary: "Restrict to proof-bearing relations (excludes plain links and alternatives)",
      },
      {
        name: "max-depth",
        takesValue: true,
        summary: "Maximum traversal depth (default 4, max 16)",
      },
      {
        name: "limit",
        takesValue: true,
        summary: "Maximum impacts (default 20, max 100)",
      },
      {
        name: "workspace",
        takesValue: true,
        summary: "Select an explicit workspace manifest",
      },
      {
        name: "repository",
        takesValue: true,
        repeatable: true,
        summary: "Select a workspace member",
      },
    ],
    json: true,
    kind: "impact.result",
    exitCodes: exitCodesFor(["bundle", "backlog"]),
    examples: ["opum-context impact LCLI-123 --kind task --direction inbound --max-depth 3"],
  },
  {
    name: "cache",
    summary: "Clear this checkout's read-only Opum Context cache, which an outside recursive delete cannot remove",
    args: "clear <path>",
    flags: [],
    json: true,
    kind: "cache.result",
    exitCodes: exitCodesFor(["read"]),
    examples: ["opum-context cache clear .claude/worktrees/review-abc1234"],
  },
  {
    name: "snapshot",
    summary: "Explicitly retain, list, or delete bounded projection snapshots",
    args: "<retain|list|delete> [snapshot-key]",
    flags: [
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "workspace-id", takesValue: true, summary: "Select a workspace scope after its manifest is removed" },
      { name: "all", takesValue: false, summary: "Delete every explicitly retained snapshot in the selected scope" },
    ],
    json: true,
    kind: "snapshot.result",
    exitCodes: exitCodesFor(["bundle", "backlog", "git", "read", "write"]),
    examples: ["opum-context snapshot retain", "opum-context snapshot list --workspace lore-workspace.json"],
  },
  {
    name: "changed",
    summary: "Compare two retained snapshots with bounded authored-fact deltas",
    args: "<from> <to>",
    flags: [
      { name: "kind", takesValue: true, repeatable: true, summary: "Select concept, task, or edge changes" },
      { name: "limit", takesValue: true, summary: "Maximum returned changes (default 100, max 1000)" },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
    ],
    json: true,
    kind: "changed.result",
    exitCodes: exitCodesFor(["bundle", "backlog", "git", "read"], [5]),
    examples: [
      "opum-context changed <from-snapshot> <to-snapshot>",
      "opum-context changed <from> <to> --kind edge --limit 200",
    ],
  },
  {
    name: "provenance",
    summary: "Trace one retained concept, task, or edge to exact source evidence",
    args: "<id>",
    flags: [
      { name: "kind", takesValue: true, required: true, summary: "Retained fact kind: concept, task, or edge" },
      {
        name: "snapshot",
        takesValue: true,
        required: true,
        summary: "Exact retained snapshot key or unambiguous commit",
      },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
    ],
    json: true,
    kind: "provenance.result",
    exitCodes: exitCodesFor(["bundle", "backlog", "git", "read"], [5]),
    examples: ["opum-context provenance stories/orders --kind concept --snapshot <snapshot-key>"],
  },
  {
    name: "explorer",
    summary: "Build a deterministic self-contained local graph explorer",
    args: "",
    flags: [
      { name: "out", takesValue: true, summary: "Repository-relative HTML output path" },
      { name: "force", takesValue: false, summary: "Replace a differing custom output file" },
      { name: "snapshot", takesValue: true, summary: "Explore one retained snapshot" },
      { name: "from", takesValue: true, summary: "Comparison source retained snapshot" },
      { name: "to", takesValue: true, summary: "Comparison target retained snapshot" },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
    ],
    json: true,
    kind: "explorer.artifact",
    exitCodes: exitCodesFor(["bundle", "backlog", "git", "read", "write"]),
    examples: [
      "opum-context explorer",
      "opum-context explorer --snapshot <snapshot-key>",
      "opum-context explorer --from <snapshot> --to <snapshot>",
    ],
  },
  {
    name: "export",
    summary: "Emit a deterministic, consumer-neutral OKF projection as JSONL",
    args: "",
    flags: [
      {
        name: "schema-version",
        takesValue: true,
        // Derived, never spelled out: the manifest and the example below advertised a hardcoded
        // "1.0" while the exporter had moved to 1.1, so `lore export --schema-version 1.0` -- the
        // tool's own documented example -- exited 2 (LCLI-512).
        summary: `Projection schema version (currently ${PROJECTION_SCHEMA_VERSION})`,
      },
    ],
    json: true,
    kind: "projection.export",
    exitCodes: exitCodesFor(["bundle", "backlog", "git"]),
    examples: ["opum-context export", `opum-context export --schema-version ${PROJECTION_SCHEMA_VERSION}`],
  },
  {
    name: "query",
    summary: "Full-text search the bundle with frontmatter filters",
    args: '["<text>"]',
    flags: [
      { name: "type", takesValue: true, summary: "Filter by concept type" },
      { name: "tag", takesValue: true, repeatable: true, summary: "Filter by tag" },
      { name: "status", takesValue: true, summary: "Filter by status" },
      { name: "limit", takesValue: true, summary: "Cap the number of hits" },
      { name: "field", takesValue: true, repeatable: true, summary: "Arbitrary frontmatter filter (k=v)" },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
      {
        name: "across-refs",
        takesValue: true,
        optionalValue: true,
        repeatable: true,
        summary: "Read origin/dev plus every open pull request into dev (bare), or the named refs",
      },
      {
        name: "allow-partial",
        takesValue: false,
        summary: "Report incomplete cross-ref coverage instead of refusing with exit 6",
      },
    ],
    json: true,
    kind: "query.results",
    // `git` is new with --across-refs (LCLI-652): the view fetches and archives other refs, so it
    // inherits the git seam's drift/6. The forge is deliberately NOT a seam here — a forge that
    // cannot answer is incomplete coverage at 6, never an error of its own.
    exitCodes: exitCodesFor(["bundle", "git"]),
    examples: [
      'opum-context query "soft delete retention"',
      "opum-context query --type Story --tag orders --status in-progress",
      'opum-context query "retention" --across-refs',
      "opum-context query --type ADR --across-refs=origin/dev --across-refs=refs/pull/426/head",
    ],
  },
  {
    name: "pack",
    summary: "Assemble a concept + neighbor summaries within a token budget",
    args: "<id>",
    flags: [
      { name: "max-tokens", takesValue: true, summary: "Token budget (labeled chars/4 estimate)" },
      { name: "depth", takesValue: true, summary: "Neighbor radius (default 1)" },
      { name: "workspace", takesValue: true, summary: "Select an explicit workspace manifest" },
      { name: "repository", takesValue: true, repeatable: true, summary: "Select a workspace member" },
    ],
    json: true,
    kind: "context.export",
    exitCodes: exitCodesFor(["bundle"]),
    examples: ["opum-context pack stories/bulk-archive-orders --max-tokens 4000 --depth 2"],
  },
  {
    name: "read",
    summary: "Read one concept exactly as authored, with no budget and no assembly",
    // `<id>[#<slug>]` is ONE positional (LCLI-681 AC2): an optional `#<slug>` names a section.
    args: "<id>[#<slug>]",
    flags: [],
    json: true,
    kind: "read.concept",
    exitCodes: exitCodesFor(["bundle"]),
    examples: [
      "opum-context read adr/0021-typed-authored-relationships-and-claim-state",
      "opum-context read adr/0021-typed-authored-relationships-and-claim-state#decision",
    ],
  },
  {
    name: "agent",
    summary: "List context profiles or compile bounded task-scoped evidence",
    args: "<list|show|context|project> [args…]",
    flags: [
      { name: "task", takesValue: true, summary: "Assigned task text for context compilation" },
      { name: "task-file", takesValue: true, summary: "Read task text from a repo-relative path or stdin (-)" },
      {
        name: "task-contract",
        takesValue: true,
        summary:
          "Compile the lean task-startup pack from a TaskContract/v1 JSON document at a repo-relative path or stdin (-)",
      },
      { name: "max-tokens", takesValue: true, summary: "Override the profile's chars/4 token budget" },
      {
        name: "provider-input-tokens",
        takesValue: true,
        summary: "Record a manually supplied provider input-token count (source: manual) in the pack's providerUsage",
      },
      { name: "out", takesValue: true, summary: "Atomically save canonical Markdown to a repo-relative path" },
      { name: "force", takesValue: false, summary: "Replace a differing regular --out file" },
      {
        name: "request",
        takesValue: true,
        summary: "Read the opum-agent-workflow v1 request envelope JSON from a repo-relative path or stdin (-)",
      },
      {
        name: "contract",
        takesValue: true,
        summary: "Serve context as the opum-agent-workflow/v1 projection (use opum-agent-workflow/v1)",
      },
      {
        name: "workspace",
        takesValue: true,
        summary: "Compile context across an explicit workspace manifest instead of this repository alone",
      },
      {
        name: "repository",
        takesValue: true,
        repeatable: true,
        summary: "Select a workspace member (repeatable; requires --workspace)",
      },
    ],
    json: true,
    kind: "agent.profiles",
    resultKinds: ["agent.profiles", "agent.profile", "agent.context.export", "agent.workflow.projection"],
    // Profile/reference validation is command-owned (extra 6), unknown profiles are
    // command-owned not_found (extra 3), and task-file/output paths reach read/write;
    // `project`'s conflict diagnostic rides exit 5 via the existing write seam.
    exitCodes: exitCodesFor(["bundle", "read", "write"], [3, 6]),
    examples: [
      "opum-context agent list",
      "opum-context agent show frontend-dev",
      'opum-context agent context frontend-dev --task "implement the checkout form"',
      "opum-context agent project frontend-dev --request request.json",
      'echo \'{"contract":"opum-agent-workflow","supportedVersions":[1],"requestId":"<32hex>","taskId":"T-1","profileId":"frontend-dev"}\' | opum-context agent context frontend-dev --contract opum-agent-workflow/v1 --json',
    ],
  },
  {
    name: "instructions",
    summary: "Print task-scoped agent guidance on demand",
    args: "[<topic>]",
    flags: [],
    json: true,
    kind: "instructions.text",
    // Static registry; the one filesystem read names the data folder in printed paths and cannot
    // fail. `extra` 3 is the unknown-topic not_found.
    exitCodes: exitCodesFor([], [3]),
    examples: ["opum-context instructions", "opum-context instructions linking"],
  },
  {
    name: "agents",
    summary: "Regenerate the agent bridges (SKILL.md + the CLAUDE.md/AGENTS.md nudge)",
    args: "",
    flags: [
      { name: "force", takesValue: false, summary: "Overwrite hand-edited generated files" },
      { name: "check", takesValue: false, summary: "Report drift without writing (CI gate for a stale bridge)" },
      {
        name: "target",
        takesValue: true,
        summary:
          "Scope to one runtime (claude|codex): its bridge only; under --check or --force its opum-lore plugin as data.plugin, and with --force the plugin update",
      },
    ],
    json: true,
    kind: "agents.result",
    // Writes the bridge (fswrite); `extra` 6 is the managed-block validation throw and the --check drift return.
    exitCodes: exitCodesFor(["write"], [6]),
    examples: ["opum-context agents", "opum-context agents --check", "opum-context agents --target claude --force"],
  },
  {
    name: "help",
    summary: "Show help, or the machine-readable command manifest under --json",
    args: "[<command>]",
    flags: [],
    json: true,
    kind: "help.manifest",
    // Static registry; the one filesystem read names the data folder in printed paths and cannot
    // fail. `extra` 3 is the unknown-command not_found.
    exitCodes: exitCodesFor([], [3]),
    examples: ["opum-context help", "opum-context help new", "opum-context help --json"],
  },
]);

/**
 * The semantic exit-code taxonomy, name → code, built from the `errors.ts`
 * constants so it can never drift from the real mapping (`validation` and `drift`
 * intentionally share `6`; `indeterminate` is `7`, LCLI-565; cli-contract §5.1/§5.3).
 */
export function exitCodeTaxonomy(): Record<string, number> {
  return { ok: EXIT_OK, uncaught: EXIT_UNCAUGHT, ...EXIT_CODES };
}

/**
 * The alias-only verbs' manifest entries (OCTX-835, DEC-317 (a4) condition 3).
 *
 * Each is DERIVED from the module verb it dispatches to rather than re-declared:
 * a second hand-kept copy of `pack`'s flags, result kind and exit-code set could
 * disagree with the verb it actually runs, and the disagreement would be
 * invisible until a consumer trusted it. Only the name and the example lines —
 * which are `lore <verb> …` prose, not contract — are rewritten.
 *
 * Empty unless {@link buildManifest} is asked for the legacy set, so the module's
 * own help and manifest never advertise these verbs.
 */
const LEGACY_MANIFEST: readonly ManifestCommand[] = deepFreeze(
  LEGACY_ONLY_COMMANDS.map((legacyName): ManifestCommand => {
    const target = LEGACY_VERB_TARGETS[legacyName] as string;
    const entry = LORE_MANIFEST.find((command) => command.name === target);
    if (entry === undefined) {
      // Unreachable while LEGACY_VERB_TARGETS names real commands; throwing here
      // turns a future rename from a silently missing verb into a load-time red.
      throw new Error(`legacy verb "${legacyName}" targets unknown command "${target}"`);
    }
    const examples = entry.examples;
    const renamed: ManifestCommand = { ...entry, name: legacyName };
    return examples === undefined
      ? renamed
      : {
          ...renamed,
          examples: examples.map((example) => example.replace(`opum-context ${target}`, `opum-context ${legacyName}`)),
        };
  }),
);

/**
 * Build the full {@link Manifest} for `lore help --json`. The returned envelope is
 * deeply frozen (AC#1): `globalFlags`/`commands` are the already-frozen module
 * singletons ({@link GLOBAL_FLAGS}/{@link LORE_MANIFEST}), `exitCodes` is a fresh
 * object frozen here, and the envelope itself is frozen last — so no caller,
 * however it bypasses the compile-time `readonly` modifiers, can mutate a manifest
 * returned by this function or poison a later call's read.
 *
 * `legacy` (OCTX-835) appends the alias-only verbs; it is set ONLY when the alias
 * launcher's marker was the first argv token, never from the environment.
 */
export function buildManifest(legacy = false): Manifest {
  const source = legacy ? [...LORE_MANIFEST, ...LEGACY_MANIFEST] : LORE_MANIFEST;
  return deepFreeze({
    schemaVersion: SCHEMA_VERSION,
    kindSchemaVersions: { ...KIND_SCHEMA_VERSIONS },
    exitCodes: exitCodeTaxonomy(),
    globalFlags: GLOBAL_FLAGS.map(renderFlag),
    commands: source.map(renderCommand),
    git: { settings: "fixed" },
  });
}

/**
 * Look up one command by its exact dispatch name (case-sensitive), or `undefined`
 * if unknown. `legacy` widens the search to the alias-only verbs, matching
 * {@link buildManifest}'s own gate. The entry's texts are rendered in the started name.
 */
export function findManifestCommand(name: string, legacy = false): ManifestCommand | undefined {
  return buildManifest(legacy).commands.find((command) => command.name === name);
}

/** Every command name the manifest advertises, in dispatch order — the set the lockstep test pins against the router. */
export function manifestCommandNames(legacy = false): readonly string[] {
  return (legacy ? [...LORE_MANIFEST, ...LEGACY_MANIFEST] : LORE_MANIFEST).map((command) => command.name);
}

/** The alias-only command names, in dispatch order — the set the legacy lockstep test pins against the router. */
export function legacyManifestCommandNames(): readonly string[] {
  return LEGACY_MANIFEST.map((command) => command.name);
}
