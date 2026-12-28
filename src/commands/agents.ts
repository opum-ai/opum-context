/**
 * commands/agents.ts — `lore agents`: generate/refresh the agent bridges (Claude, and Codex where one
 * already exists — see {@link hasCodexBridge}).
 *
 * The thin, side-effecting layer over the pure {@link planBridge} (core/agent-bridge.ts): it resolves
 * the two bridge paths, reads their current bytes, asks core what each file's next state should be,
 * and applies the writes — unless `--check`, which reports drift and writes nothing. All the bytes
 * and all the decisions live in core; only the filesystem IO and the exit-code selection live here
 * (lore-design §2.1), exactly as `lore init` splits `runInit` from `buildScaffold`.
 *
 * Contract (docs/reference/cli-surface.md §agents): no positional args; `--force` overwrites a
 * differing (possibly hand-edited) SKILL.md; `--check` reports drift without writing — a CI gate for
 * a stale bridge, returning exit `6` (`drift`) when anything is out of date, `0` otherwise. Output is
 * `kind: agents.result`. A malformed `lore:agents` marker pair in CLAUDE.md surfaces as the
 * `validation` error {@link upsertManagedBlock} throws (exit 6), never a silent guess.
 */

import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAgentPluginPort } from "../adapters/agent-plugins";
import { loadConfig, type SkillSource } from "../config";
import {
  AGENT_BLOCK_LABEL,
  type BridgeAction,
  CLAUDE_MD_REL_PATH,
  planBridge,
  SKILL_REL_PATH,
} from "../core/agent-bridge";
import {
  type AgentPluginCheck,
  type AgentPluginChecks,
  type AgentPluginPort,
  type AgentPluginUpdateReport,
  type AgentPluginUpdateReports,
  type AgentRuntime,
  detectLorePlugins,
  notRunReport,
  renderPluginPlain,
  renderPluginPretty,
  thenMaybe,
  updateLorePlugin,
} from "../core/agent-plugins";
import {
  AGENTS_MD_REL_PATH,
  CODEX_AGENT_BLOCK_LABEL,
  CODEX_LEGACY_SKILL_REL_PATH,
  CODEX_SKILL_REL_PATH,
  planCodexBridge,
} from "../core/codex-bridge";
import { inStartedName } from "../core/command-name";
import {
  ANSI,
  EXIT_CODES,
  EXIT_OK,
  isRefusedStart,
  paint,
  readBytesIfPresent,
  readFileIfPresent,
  WarningCollector,
  type Writer,
} from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { readAgentGovernance } from "./agent-governance";
import { parseCommandArgs, usage } from "./args";
import type { KnownIgnored } from "./discover";
import {
  type AtomicRollbackWrite,
  assertNoSymlinkInAnyPath,
  ensureDir,
  type FinishStep,
  writeFileAtomic,
  writeManyAtomicOrRollback,
} from "./fswrite";

/** Options for {@link runAgents}; `root` and the stdout stream are injectable for tests. */
export interface AgentsOptions {
  /** The repo root the bridge is written into. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** stderr sink for warnings; defaults to `process.stderr`. */
  stderr?: Writer;
  /**
   * How `lore agents` reads, and under `--target <runtime> --force` updates, the opum-lore
   * marketplace plugin (LCLI-592, LCLI-593); defaults to each runtime's own CLI, or to nothing at all
   * under `OPUM_CONTEXT_AGENT_PLUGINS=off`. Injected in tests so no test reaches the machine's real agent
   * install.
   */
  agentPlugins?: AgentPluginPort;
}

/** The `agents.result` payload: the run's mode plus the decided next state of each bridge file. */
export interface AgentsResult {
  /** The repo root the bridge was generated in. */
  root: string;
  /** Whether this was a `--check` run (report only, no writes). */
  check: boolean;
  /** Whether `--force` was given. */
  force: boolean;
  /** Each bridge file and what happened (or would happen, under `--check`) to it. */
  files: ReadonlyArray<{
    path: string;
    action: BridgeAction;
    /** On a `protected` file only: the bytes a plain `lore agents --force` would write (LCLI-765, DEC-238 a6). JSON only. */
    pending?: string;
  }>;
  /** Where this run resolved `.claude/skills/lore/SKILL.md` to come from (LCLI-446). */
  skillSource: SkillSource;
  /**
   * The runtime a `--target` call named (LCLI-593). Absent on a bare call, which covers whatever
   * bridges the repository has selected.
   */
  target?: AgentRuntime;
  /**
   * A `--check` or `--force` call with NO `--target` (LCLI-592, LCLI-593): the opum-lore marketplace
   * plugin for every runtime whose bridge this run covered, keyed by runtime (`plugins.claude`,
   * `plugins.codex`) exactly like `lore init`'s `data.plugins`. Each entry has quest-cli's QCLI-371
   * shape; on a `--force` run (not `--check`) each is also an update report whose `update` is always
   * `not-run`, because a call naming no runtime is consent to updating none (rulings 25, 27). Never
   * part of the exit code. Absent on a plain write (orchestrator ruling B: detection only under
   * `--check` or `--force`), when no Claude or Codex bridge was covered, and on every `--target` call.
   */
  plugins?: AgentPluginChecks | AgentPluginUpdateReports;
  /**
   * A `--target <runtime>` call under `--check` or `--force` only (LCLI-593; a plain targeted write
   * detects nothing, ruling B): that runtime's opum-lore plugin state, and on a `--force` run (not
   * `--check`) the outcome of its update. opum-doc's ADR Amendment 5, ruling 27
   * (main 99e8ce5): `data.plugin` appears exactly when a runtime is named, never otherwise, because a
   * bare field's meaning must not depend on which runtime happens to be checked first. So `plugin`
   * and `plugins` are never both present.
   */
  plugin?: AgentPluginCheck | AgentPluginUpdateReport;
}

/** The parsed, validated arguments {@link applyAgentsBridge} needs — `root` plus `--force`/`--check`. */
export interface ApplyAgentsOptions {
  /** The repo root the bridge is written into (or checked against). */
  root: string;
  /** `--force`: overwrite a differing (possibly hand-edited) SKILL.md. */
  force: boolean;
  /** `--check`: report drift without writing. */
  check: boolean;
  /**
   * Also plan the Codex bridge, where one already exists (LCLI-364). Opt-in, and the opt-in is
   * load-bearing: only `lore agents` sets it.
   *
   * `lore init --claude` shares this function but is a SCOPED request — set up the Claude bridge —
   * and `lore init --codex` has its own {@link applyCodexBridge} for the other half. Covering codex
   * here unconditionally made `--claude` report and regenerate files the user did not ask about,
   * which the E2E harness caught: `LCLI-298 AC3` pins `lore init --claude`'s reported file list to
   * exactly the two Claude bridge files. `lore agents`, by contrast, means "the bridges are
   * current", so it wants both.
   */
  includeCodex?: boolean;
  /**
   * `lore agents --target <runtime>` (LCLI-593, ADR ruling 27): plan that runtime's bridge ONLY, and
   * plan it whether or not its artifacts exist yet, the same way `lore init --claude`/`--codex` is an
   * explicit ask that always means exactly what it names. The other runtime's bridge is neither
   * planned, written nor checked. `agents.skill_source` still governs SKILL.md here, because this is
   * still `lore agents` keeping a selected bridge current rather than `init` setting one up.
   */
  target?: AgentRuntime;
  /** The ignored-files answer asked before the caller's first write (`lore init`, OCTX-970). */
  knownIgnored?: KnownIgnored;
}

/**
 * Plan both bridge files from their on-disk bytes and apply the writes (unless `check`) — the pure
 * side-effecting core of `lore agents`, extracted (LORE-260) so `lore init`'s wizard/flags can fold
 * the agent bridge into one onboarding run without going through `runAgents`' own arg-parsing/emit
 * (which would print a second, separate envelope onto the SAME stdout `lore init` owns — the
 * `--json` contract requires stdout be exclusively `init`'s own envelope, cli-contract §4). Returns
 * the {@link AgentsResult}; the caller decides what to do with it (emit it directly for `lore agents`
 * itself, or fold it into a larger structured result for `lore init`).
 */
export function applyAgentsBridge(options: ApplyAgentsOptions): AgentsResult {
  const { root, force, check, includeCodex = false, target } = options;

  const skillOnDisk = normalizeOnDisk(readFileIfPresent(join(root, SKILL_REL_PATH), SKILL_REL_PATH));
  const claudeRaw = readFileIfPresent(join(root, CLAUDE_MD_REL_PATH), CLAUDE_MD_REL_PATH);
  const claudeOnDisk = normalizeOnDisk(claudeRaw);
  // Detected from the RAW (pre-normalization) bytes, so a refresh of just the managed block can
  // re-apply the file's own BOM/EOL convention instead of silently rewriting it to LF/no-BOM
  // (LORE-128) — see reapplyDiskStyle below.
  const claudeStyle = detectDiskStyle(claudeRaw);

  // The codex bridge is planned alongside, but ONLY where one already exists (LCLI-364). See
  // {@link hasCodexBridge} for why presence, not absence, is what arms it.
  const codexSkillRaw = readFileIfPresent(join(root, CODEX_SKILL_REL_PATH), CODEX_SKILL_REL_PATH);
  const codexLegacyRaw = readFileIfPresent(join(root, CODEX_LEGACY_SKILL_REL_PATH), CODEX_LEGACY_SKILL_REL_PATH);
  const agentsRaw = readFileIfPresent(join(root, AGENTS_MD_REL_PATH), AGENTS_MD_REL_PATH);
  const agentsStyle = detectDiskStyle(agentsRaw);

  // Pass both flags through: a differing SKILL.md is `protected` unless `--force` was given, AND
  // `--check` is not in effect. `--check` never writes, so `--force` cannot actually take effect
  // during one — `planBridge` must not report `updated` (a claimed write) for a run that performs
  // none, or the printed trailer falls through to the inert plain-`lore agents` remedy, which
  // leaves the file `protected` again and CI stays red (LORE-129).
  //
  // Armed unconditionally for a SCOPED request (`includeCodex` false: `lore init --claude`/`--agents`
  // sharing this function) — an explicit ask always means it, regardless of what else exists. Gated
  // by {@link hasClaudeBridge} for the bare `lore agents` call (`includeCodex` true, "keep whatever's
  // selected current"), so a repository that opted into Codex alone is not handed an uninvited Claude
  // bridge it can never clear from its own `--check` gate (LCLI-437).
  //
  // `--target` (LCLI-593) overrides both presence rules: the named runtime is armed unconditionally
  // and the other is not armed at all.
  const claudeArmed =
    target !== undefined
      ? target === "claude"
      : !includeCodex || hasClaudeBridge(skillOnDisk, claudeRaw, codexSkillRaw, agentsRaw, codexLegacyRaw);
  const codexArmed =
    target !== undefined
      ? target === "codex"
      : includeCodex && hasCodexBridge(codexSkillRaw, agentsRaw, codexLegacyRaw);
  // Explicit beats config, same rule as claudeArmed above: a SCOPED request (`lore init
  // --claude`/`--agents`) always materializes SKILL.md regardless of `agents.skillSource` — only
  // the bare `lore agents` call ("keep whatever's selected current") is scoped to the persisted
  // config, so `lore agents --check` run bare in CI sees the repo's own opt-in without a flag.
  const skillSource = includeCodex ? loadConfig({ root }).agents.skillSource : "repo";
  // The Constitution core and Constants pointer (LCLI-597, OPAG-425 R8), rendered into BOTH managed
  // blocks from the same read, so `lore init --claude`, `lore init --codex` and `lore agents` can
  // never write a block the others' `--check` calls drift. Read only when a bridge is planned: a run
  // that plans nothing has no block to render into.
  const governance = claudeArmed || codexArmed ? readAgentGovernance(root, options.knownIgnored) : [];
  const plan = claudeArmed
    ? planBridge({ skillOnDisk, claudeOnDisk, force, check, skillSource, governance })
    : { files: [] };

  const codexPlan = codexArmed
    ? planCodexBridge({
        skillOnDisk: normalizeOnDisk(codexSkillRaw),
        agentsOnDisk: normalizeOnDisk(agentsRaw),
        legacySkillOnDisk: normalizeOnDisk(codexLegacyRaw),
        force,
        check,
        governance,
      })
    : { files: [] };
  const files = [...plan.files, ...codexPlan.files];

  if (!check) {
    // "removed" targets are swept alongside write targets: deleting through a symlinked ancestor
    // is exactly as unsafe as writing through one, and this is the one place a bridge file plan
    // yields anything other than a write (LCLI-442).
    const targets = files
      .filter((file) => file.contents !== null || file.action === "removed")
      .map((file) => file.path);
    // Swept as a whole before either file is written (LORE-93 AC#5) — `lore agents` writes two
    // files per run, and a bad target reached second in the loop must not leave the first already
    // written; ensureDir's own per-call guard alone is reactive to loop order.
    assertNoSymlinkInAnyPath(root, targets);
    const rollbackWrites: AtomicRollbackWrite[] = [];
    const removals: Array<{ abs: string; relPath: string }> = [];
    for (const file of files) {
      if (file.action === "removed") {
        removals.push({ abs: join(root, file.path), relPath: file.path });
        continue;
      }
      if (file.contents === null) {
        continue; // unchanged, protected, or orphaned-without-force — leave the file untouched
      }
      const absPath = join(root, file.path);
      const relDir = dirname(file.path);
      if (relDir !== "." && !existsSync(join(root, relDir))) {
        ensureDir(root, relDir);
      }
      // CLAUDE.md is a managed-block refresh over a user's hand-authored file: re-apply its
      // original BOM/EOL convention before writing (LORE-128). SKILL.md is wholesale-regenerated
      // (planSkill), so no such preservation applies there.
      // CLAUDE.md and AGENTS.md are managed-block refreshes over hand-authored files, so each
      // re-applies its OWN original BOM/EOL convention (LORE-128). Both SKILL.md files are
      // wholesale-regenerated, so no such preservation applies to them.
      const contents =
        file.path === CLAUDE_MD_REL_PATH
          ? reapplyDiskStyle(file.contents, claudeStyle)
          : file.path === AGENTS_MD_REL_PATH
            ? reapplyDiskStyle(file.contents, agentsStyle)
            : file.contents;
      rollbackWrites.push({
        abs: absPath,
        relPath: file.path,
        before: readBytesIfPresent(absPath, file.path),
        after: contents,
      });
    }
    let finish: FinishStep | undefined;
    if (removals.length > 0) {
      finish = (onRollback) => {
        for (const { abs, relPath } of removals) {
          const mode = statSync(abs).mode & 0o7777;
          const before = readFileSync(abs);
          onRollback(() => {
            if (!existsSync(abs)) {
              writeFileAtomic(abs, before, relPath);
              chmodSync(abs, mode);
            }
          }, relPath);
          unlinkSync(abs);
        }
      };
    }
    writeManyAtomicOrRollback(rollbackWrites, writeFileAtomic, finish);
  }

  return {
    root,
    check,
    force,
    files: files.map((file) => ({
      path: file.path,
      action: file.action,
      ...(file.pending !== undefined ? { pending: file.pending } : {}),
    })),
    skillSource,
    ...(target !== undefined ? { target } : {}),
  };
}

/**
 * Whether this repository has a **codex bridge to keep current** — the condition that arms the
 * codex half of `lore agents` (LCLI-364).
 *
 * The conditional is the load-bearing part, not an optimization. Before this, `--check` gated only
 * the Claude bridge and no workflow referenced codex at all, so `.agents/skills/lore/SKILL.md` and
 * AGENTS.md's managed block could drift from their generators indefinitely — and did: AGENTS.md was
 * found missing the `workspace` topic while CLAUDE.md, which has a gate, was current (LCLI-362).
 * One artifact enumerated and checked, its twin not, and the green check on the first reading as
 * coverage of both.
 *
 * But checking UNCONDITIONALLY would be its own defect. A repository that never opted into Codex has
 * no `.agents/skills/lore` skill and no `lore:agents` block in AGENTS.md; planning the codex bridge there reports
 * `created` — drift — and turns every Claude-only repository permanently red. A gate everybody has
 * to disable protects nothing. So presence arms it: `lore init --codex` is what opts a repository in,
 * and from then on its codex bridge is held to the same standard as its Claude one.
 *
 * Either artifact alone counts. A repository whose AGENTS.md carries the block but whose SKILL.md was
 * deleted is exactly the drift worth catching, and so is the reverse.
 */
function hasCodexBridge(
  codexSkillRaw: string | undefined,
  agentsRaw: string | undefined,
  codexLegacyRaw?: string | undefined,
): boolean {
  // `readFileIfPresent` signals "absent" with `undefined`, not `null` -- a `!== null` test here is
  // true for a MISSING file and silently arms the codex half in every Claude-only repository,
  // creating the very `.agents/` tree whose absence was supposed to disarm it.
  if (codexSkillRaw !== undefined) return true;
  // A skill an older lore left at the pre-LCLI-771 path is still proof the repository opted in, and
  // arming on it is what lets `--check` report the leftover instead of staying silent about it.
  if (codexLegacyRaw !== undefined) return true;
  return agentsRaw !== undefined && agentsRaw.includes(CODEX_AGENT_BLOCK_LABEL);
}

/**
 * Whether the bare `lore agents` call ("keep whatever's selected current") should treat the Claude
 * bridge as selected — LCLI-437's fix, symmetric to {@link hasCodexBridge} with one asymmetry
 * preserved on purpose: `lore agents` has always bootstrapped the Claude bridge on a totally fresh
 * repository (neither bridge's artifacts present), and that default must not flip for the many
 * repositories that never opted into anything yet. So Claude arms itself whenever ITS OWN artifacts
 * are present, OR when NEITHER bridge's artifacts are present. It disarms only for the one case that
 * was actually broken: a repository that opted into Codex alone. Before this, `lore agents --check`
 * on a Codex-only repository (`lore init --codex`, no `--agents`/`--claude`) proposed creating a
 * Claude bridge nobody asked for and could never pass its own gate — the exact repro in LCLI-437.
 *
 * Not consulted for a SCOPED request (`lore init --claude`/`--agents`, `includeCodex` false in the
 * caller): an explicit ask for the Claude bridge always means it, regardless of what else exists.
 */
function hasClaudeBridge(
  skillOnDisk: string | null,
  claudeRaw: string | undefined,
  codexSkillRaw: string | undefined,
  agentsRaw: string | undefined,
  codexLegacyRaw?: string | undefined,
): boolean {
  if (skillOnDisk !== null) return true;
  if (claudeRaw?.includes(AGENT_BLOCK_LABEL)) return true;
  return !hasCodexBridge(codexSkillRaw, agentsRaw, codexLegacyRaw);
}

/**
 * Run `lore agents`: the thin CLI layer over {@link applyAgentsBridge} — parse the arguments, apply
 * the bridge, render the result, and return the exit code. `--check` writes nothing and returns `6`
 * (`drift`) when any file is out of date, `0` otherwise; a normal run returns `0` (a differing
 * SKILL.md left `protected` for lack of `--force` is reported, not an error — `--check` is the gate).
 */
export function runAgents(options: AgentsOptions): number | Promise<number> {
  const { force, check, target } = parseAgentsArgs(options.args);
  // A bare `lore agents` means "the bridges are current", so it covers Codex too where one exists;
  // `--target` narrows it to the one runtime named (LCLI-593).
  const apply = (knownIgnored?: KnownIgnored): AgentsResult =>
    applyAgentsBridge({ root: options.root, force, check, includeCodex: true, target, knownIgnored });
  let result: AgentsResult;
  try {
    result = apply();
  } catch (error) {
    if (!isRefusedStart(error)) throw error;
    // As without git: no file counts as ignored. The refusal comes before the first write.
    const warnings = new WarningCollector();
    warnings.add((error as Error).message);
    warnings.flush({ color: options.output.color, stderr: options.stderr });
    result = apply({ ignored: null });
  }
  const drift = result.files.some((file) => file.action !== "unchanged");
  const finish = (data: AgentsResult): number => {
    emit(agentsRenderable(data), options.output, options.stdout);
    // The plugin report, and any update, never moves the exit code (LCLI-592, LCLI-593; ADR ruling
    // 19): only bridge drift does, so a failed update still exits 0.
    return check && drift ? EXIT_CODES.drift : EXIT_OK;
  };
  // Plugin state is detected and reported ONLY under `--check` or `--force` (orchestrator ruling B on
  // LCLI-593): a plain write-mode `lore agents` starts no runtime and reports no plugin state, with or
  // without `--target`. Ruling 27 governs WHERE state appears when it is reported: as `data.plugin`
  // for the runtime a `--target` named, otherwise as `data.plugins.<runtime>`. Detected after the
  // bridge plan on purpose — the plan is what says which runtimes this run covered. Synchronous under
  // OPUM_CONTEXT_AGENT_PLUGINS=off unless an update could run, so the off path returns a plain number exactly
  // as before.
  if (!check && !force) return finish(result);
  const runtimes = target !== undefined ? [target] : coveredRuntimes(result);
  if (runtimes.length === 0) return finish(result);
  const port = options.agentPlugins ?? createAgentPluginPort(options.root);
  // Only the manual update command mutates (ruling 19): `--force`, and never together with `--check`.
  const updating = force && !check;
  return thenMaybe(detectLorePlugins(port, runtimes, options.root), (checks) => {
    if (target !== undefined) {
      const detected = checks[target] as AgentPluginCheck;
      if (!updating) return finish({ ...result, plugin: detected });
      // The one place lore mutates a plugin install: an INSTALLED plugin, of the runtime this call
      // NAMED (rulings 19, 21, 25, 26 iii). updateLorePlugin runs nothing for any other state.
      return thenMaybe(updateLorePlugin(port, detected), (plugin) => finish({ ...result, plugin }));
    }
    if (!updating) return finish({ ...result, plugins: checks });
    // A bare `--force` names no runtime, so it is consent to updating none (rulings 25, 27): every
    // entry is reported `not-run` with its remedy, through a function that takes no port at all.
    const reports: AgentPluginUpdateReports = {};
    for (const runtime of runtimes) {
      reports[runtime] = notRunReport(checks[runtime] as AgentPluginCheck, false);
    }
    return finish({ ...result, plugins: reports });
  });
}

/** The runtimes whose bridge this run planned, Claude first: the files a plan covers say which bridges were armed. */
function coveredRuntimes(result: AgentsResult): AgentRuntime[] {
  const paths = new Set(result.files.map((file) => file.path));
  const runtimes: AgentRuntime[] = [];
  if (paths.has(SKILL_REL_PATH) || paths.has(CLAUDE_MD_REL_PATH)) runtimes.push("claude");
  if (paths.has(CODEX_SKILL_REL_PATH) || paths.has(AGENTS_MD_REL_PATH)) runtimes.push("codex");
  return runtimes;
}

/** Every plugin entry on a result, Claude first: the targeted `plugin`, or each of `plugins`. */
function pluginChecks(data: AgentsResult): Array<AgentPluginCheck | AgentPluginUpdateReport> {
  if (data.plugin !== undefined) return [data.plugin];
  return [data.plugins?.claude, data.plugins?.codex].filter((check) => check !== undefined);
}

/** The runtimes `--target` accepts: the two with a lore bridge and an opum-lore marketplace plugin. */
const AGENT_TARGETS: readonly AgentRuntime[] = ["claude", "codex"];

/**
 * Parse `agents`' tokens: no positionals; boolean `--force`/`--check`; at most one `--target
 * claude|codex`. A positional, an unknown flag, a repeated `--target` or an unknown runtime is a
 * `usage` error (exit 2).
 */
function parseAgentsArgs(args: readonly string[]): { force: boolean; check: boolean; target?: AgentRuntime } {
  const { positionals, flags, values } = parseCommandArgs(args, "agents");
  if (positionals.length > 0) {
    throw usage(
      `${inStartedName("`opum-context agents`")} takes no arguments, got "${positionals[0]}"`,
      inStartedName("run `opum-context agents [--check] [--force] [--target claude|codex]`"),
      {
        unexpected: [...positionals],
      },
    );
  }
  const targets = values.get("target") ?? [];
  if (targets.length > 1) {
    throw usage(
      "`--target` names one runtime, and was given more than once",
      "pass `--target claude` or `--target codex` once",
      {
        target: [...targets],
      },
    );
  }
  const named = targets[0];
  if (named !== undefined && !AGENT_TARGETS.includes(named as AgentRuntime)) {
    throw usage(`unknown --target "${named}"`, "pass `--target claude` or `--target codex`", { target: named });
  }
  return {
    force: flags.has("force"),
    check: flags.has("check"),
    ...(named !== undefined ? { target: named as AgentRuntime } : {}),
  };
}

/**
 * Coerce a raw read (absent → `undefined`) into the `string | null` the planner expects, normalizing
 * line endings and a leading BOM to LF — the line-ending half of concept.ts's `normalizeInput`, so a
 * CRLF/lone-CR/BOM-prefixed file compares equal to the LF-only generated content instead of reading
 * as spurious drift. It deliberately does NOT strip leading whitespace the way `normalizeInput` does:
 * that would clobber the head of a user's hand-authored CLAUDE.md.
 */
function normalizeOnDisk(raw: string | undefined): string | null {
  return raw === undefined ? null : raw.replace(/^\uFEFF+/, "").replace(/\r\n?/g, "\n");
}

/** A file's on-disk BOM presence and dominant line-ending convention, detected from its RAW bytes. */
interface DiskStyle {
  /** Whether the raw file began with a UTF-8 BOM (`\uFEFF`). */
  readonly bom: boolean;
  /** The dominant EOL sequence: `\r\n` (CRLF) or `\r` (lone CR) if either appears, else `\n` (LF). */
  readonly eol: "\n" | "\r\n" | "\r";
}

/** The default style: no BOM, LF endings — a no-op for {@link reapplyDiskStyle}, and what a freshly-created file gets. */
const LF_NO_BOM_STYLE: DiskStyle = { bom: false, eol: "\n" };

/**
 * Detect `raw`'s BOM + dominant EOL convention from its UN-normalized bytes (before
 * {@link normalizeOnDisk} strips/collapses them), so a managed-block refresh can re-apply the
 * file's own convention on write-back instead of silently rewriting it (LORE-128). An absent file
 * reports {@link LF_NO_BOM_STYLE} — nothing to preserve, so a fresh file is written LF/no-BOM as
 * before. CRLF is checked before lone CR since every `\r\n` also contains a `\r`.
 */
function detectDiskStyle(raw: string | undefined): DiskStyle {
  if (raw === undefined) {
    return LF_NO_BOM_STYLE;
  }
  const bom = raw.startsWith("\uFEFF");
  const eol = raw.includes("\r\n") ? "\r\n" : raw.includes("\r") ? "\r" : "\n";
  return { bom, eol };
}

/**
 * Re-apply a detected {@link DiskStyle} to freshly-planned (LF, no-BOM) `contents` before writing
 * it back, so refreshing just the `lore:agents` managed block does not silently rewrite a CRLF
 * and/or BOM-prefixed CLAUDE.md to LF-only / BOM-stripped beyond the block itself (LORE-128).
 * `contents` itself is always pure LF (built from {@link normalizeOnDisk}'d input plus template
 * strings that only ever use `\n`), so a blanket `\n` -> `style.eol` replace is safe and exact. A
 * no-op for {@link LF_NO_BOM_STYLE}.
 */
function reapplyDiskStyle(contents: string, style: DiskStyle): string {
  const withEol = style.eol === "\n" ? contents : contents.replace(/\n/g, style.eol);
  return style.bom ? `\uFEFF${withEol}` : withEol;
}

/** Build the `agents.result` {@link Renderable}. */
function agentsRenderable(data: AgentsResult): Renderable<AgentsResult> {
  return { kind: "agents.result", data, pretty: renderPretty, plain: renderPlain };
}

/** One template shared with quest (QCLI-543): only the tool name and paths vary. */
function legacyLeftoverMessage(): string {
  const tool = inStartedName("opum-context");
  return `${CODEX_LEGACY_SKILL_REL_PATH} is a leftover: ${tool} now writes its Codex skill to ${CODEX_SKILL_REL_PATH}. Move or delete it by hand; ${tool} never deletes it.`;
}

/**
 * The per-action verb shown for a file: the drift status (`--check`) or the applied action (write
 * path). `path`/`skillSource` exist only to catch one specific case (LCLI-446): under
 * `skillSource: "plugin"`, SKILL.md's `"unchanged"` action is reachable ONLY when the file is
 * absent (see `planSkill` in `agent-bridge.ts` — a present file is always `"orphaned"`/`"removed"`
 * there, never `"unchanged"`), so the generic "up to date" label would otherwise claim a
 * maintained, matching file where none is meant to exist at all.
 */
function actionLabel(path: string, action: BridgeAction, check: boolean, skillSource: SkillSource): string {
  if (action === "unchanged" && path === SKILL_REL_PATH && skillSource === "plugin") {
    return check ? "correctly absent (skill source: plugin)" : "absent (skill source: plugin)";
  }
  if (path === CODEX_LEGACY_SKILL_REL_PATH && action === "orphaned") {
    return check ? `orphaned (${legacyLeftoverMessage()})` : "orphaned";
  }
  if (check) {
    if (action === "protected") {
      return "out of date (protected; needs --force)";
    }
    if (action === "orphaned") {
      return inStartedName(
        "orphaned (config says the skill comes from the plugin; delete this file, or run opum-context agents --force to remove it)",
      );
    }
    return action === "unchanged" ? "up to date" : "out of date";
  }
  return action;
}

/** Stable, token-shaped equivalent of {@link actionLabel} for `--plain`. */
function plainActionLabel(path: string, action: BridgeAction, check: boolean, skillSource: SkillSource): string {
  if (action === "unchanged" && path === SKILL_REL_PATH && skillSource === "plugin") {
    return "absent-plugin-sourced";
  }
  if (check && action === "protected") {
    return "out-of-date-protected";
  }
  if (check && action === "orphaned") {
    return "orphaned";
  }
  return actionLabel(path, action, check, skillSource).replace(/ /g, "-");
}

/**
 * The colour each {@link BridgeAction} paints in `pretty` mode: `unchanged` is dim (nothing
 * happened), `protected` is a warning (a hand-edited file was deliberately left untouched — see
 * {@link renderTrailer}), and `created`/`updated` are a success green. A total `Record`, not a
 * chain of `===` checks with a trailing fallback: TypeScript requires every {@link BridgeAction}
 * literal as a key, so a sixth/future variant added to that union without a matching entry here is
 * a compile error (`bun run typecheck` fails), not a silent runtime fall-through to some default
 * colour. That total mapping is also why there is no fallback to reconsider — an action outside the
 * union cannot reach {@link bridgeActionColor} at all, well-typed callers included.
 */
const BRIDGE_ACTION_COLOR: Record<BridgeAction, string> = {
  unchanged: ANSI.dim,
  protected: ANSI.yellow,
  orphaned: ANSI.yellow,
  created: ANSI.green,
  updated: ANSI.green,
  removed: ANSI.green,
};

/**
 * The colour a bridge file's {@link BridgeAction} paints in `pretty` mode — see
 * {@link BRIDGE_ACTION_COLOR}. Exported (LORE-267) so `lore init`'s own renderer (init.ts) paints
 * the exact same {@link BridgeAction} in the exact same colour, instead of keeping a second,
 * hand-maintained copy of this mapping that can silently drift from this one — which is exactly how
 * `protected` came to render green here (the old two-way `unchanged`-or-green split) while `init`
 * already painted it yellow.
 */
export function bridgeActionColor(action: BridgeAction): string {
  return BRIDGE_ACTION_COLOR[action];
}

/**
 * What a plugin-reporting run (`--check`/`--force`) says about the limits of its own `up-to-date` (LCLI-765,
 * DEC-238 a5). `up-to-date` covers the managed block and the skill file, never plugin enablement, and the
 * exit code does not depend on enablement either: that belongs to the machine, not the repository. The
 * second note is the one case where the reader would otherwise infer a skill exists: `skill_source =
 * "plugin"`, no per-repo file, and a Claude plugin that is disabled or absent. Unreadable state says nothing.
 */
function coverageNotes(data: AgentsResult): Array<{ record: string; sentence: string }> {
  const checks = pluginChecks(data);
  if (checks.length === 0) return [];
  const notes = [
    {
      record: "agents-coverage",
      sentence: "up-to-date covers the managed block and the skill file only, not plugin enablement",
    },
  ];
  const claude = checks.find((check) => check.runtime === "claude");
  const skillAbsent = data.files.some((file) => file.path === SKILL_REL_PATH && file.action === "unchanged");
  if (
    data.skillSource === "plugin" &&
    skillAbsent &&
    (claude?.state === "disabled" || claude?.state === "not-installed")
  ) {
    notes.push({ record: "agents-skill-reachability", sentence: "no lore skill is reachable in this checkout" });
  }
  return notes;
}

/** Human view: a heading, one line per file, and an actionable trailer for stale/protected state. */
function renderPretty(data: AgentsResult, opts: { color: boolean }): string {
  const head = data.check ? `Checking the lore agent bridge at ${data.root}` : `lore agent bridge at ${data.root}`;
  const lines = [head];
  for (const file of data.files) {
    const label = actionLabel(file.path, file.action, data.check, data.skillSource);
    const color = bridgeActionColor(file.action);
    lines.push(`  ${paint(label, color, opts.color)} ${file.path}`);
  }
  const trailer = renderTrailer(data);
  if (trailer !== undefined) {
    lines.push(paint(trailer, ANSI.yellow, opts.color));
  }
  for (const check of pluginChecks(data)) {
    lines.push(...renderPluginPretty(check));
  }
  lines.push(...coverageNotes(data).map((note) => `  ${note.sentence}`));
  return lines.join("\n");
}

/** ANSI-free, diff-stable view: one `<action> <path>` line each, plus any trailer as a plain line. */
function renderPlain(data: AgentsResult): string {
  const lines = data.files.map(
    (file) => `${plainActionLabel(file.path, file.action, data.check, data.skillSource)} ${file.path}`,
  );
  const trailer = renderTrailer(data);
  if (trailer !== undefined) {
    lines.push(trailer);
  }
  for (const check of pluginChecks(data)) {
    lines.push(...renderPluginPlain(check));
  }
  lines.push(...coverageNotes(data).map((note) => `${note.record} ${note.sentence}`));
  return lines.join("\n");
}

/**
 * The trailing advisory line, or `undefined` when none applies. The remedy depends on *why* the
 * bridge is stale: a differing (hand-edited) SKILL.md is `protected` and can only be regenerated with
 * `--force` (a plain `lore agents` would leave it untouched), so the hint must say `--force` whenever a
 * protected file is present — under `--check` (where the inert plain remedy would otherwise keep CI
 * red) and on a normal run alike.
 *
 * Exported (LORE-260 review round 2, MINOR-4) so `lore init`'s own renderers can reuse this EXACT
 * trailer for the agent-bridge step it folds in, instead of dropping it: LORE-129 established this
 * line as load-bearing (a `protected` file with no visible remedy reads as silent success), and
 * `init`'s own rendering must not regress it just because it's a second, thinner caller.
 */
export function renderTrailer(data: AgentsResult): string | undefined {
  // The legacy-path leftover is reported ALONGSIDE whatever else the run found, never instead of it:
  // a leftover plus a hand-edited skill must keep the `--force` remedy for the skill (LCLI-771).
  const isLegacy = (file: { path: string; action: string }): boolean =>
    file.path === CODEX_LEGACY_SKILL_REL_PATH && file.action === "orphaned";
  const base = renderBaseTrailer({ ...data, files: data.files.filter((file) => !isLegacy(file)) });
  if (!data.files.some(isLegacy)) return base;
  const note = data.check ? `${legacyLeftoverMessage()} (exit 6)` : legacyLeftoverMessage();
  return base === undefined ? note : `${base}\n${note}`;
}

function renderBaseTrailer(data: AgentsResult): string | undefined {
  const hasProtected = data.files.some((file) => file.action === "protected");
  const hasOrphaned = data.files.some((file) => file.action === "orphaned");
  if (data.check) {
    const stale = data.files.some((file) => file.action !== "unchanged");
    if (!stale) {
      return undefined;
    }
    if (hasOrphaned) {
      return inStartedName(
        "bridge carries a file config says should not exist — delete it, or run `opum-context agents --force` to remove it (exit 6)",
      );
    }
    return hasProtected
      ? inStartedName(
          "bridge is out of date — a hand-edited file needs `opum-context agents --force` to regenerate (exit 6)",
        )
      : inStartedName("bridge is out of date — run `opum-context agents` to regenerate (exit 6)");
  }
  if (hasOrphaned) {
    const count = data.files.filter((file) => file.action === "orphaned").length;
    return inStartedName(
      `${count} file(s) should not exist per agents.skill_source = "plugin" and were left in place — delete by hand, or run \`opum-context agents --force\` to remove one generated by ${inStartedName("opum-context")}`,
    );
  }
  if (!hasProtected) {
    return undefined;
  }
  const count = data.files.filter((file) => file.action === "protected").length;
  return inStartedName(
    `${count} file(s) look hand-edited and were left untouched — run \`opum-context agents --force\` to overwrite`,
  );
}
