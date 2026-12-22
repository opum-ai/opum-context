/**
 * core/agent-plugins.ts — whether an agent runtime has the `opum-lore` marketplace plugin (LCLI-592).
 *
 * The binding decision is opum-doc's ADR "Distribute lore and quest agent skills through the plugin
 * marketplace" (main `99e8ce5`, Amendments 1-5). `lore init` and `lore agents` report which of four
 * states a selected runtime is in, and the command to run next. `init` and `--check` never run it:
 * they do not mutate the user's agent install (ruling 19). The one mutation is LCLI-593's: `lore
 * agents --target <runtime> --force` updates that runtime's INSTALLED plugin (rulings 19, 25, 27) —
 * never installs one, never enables one (ruling 21), never for a runtime the call did not name, and
 * never for a Claude row whose scope is `managed` (Amendment 6, ruling 28, LCLI-604: main `b4368735`).
 * Ruling (d) requires lore and quest to do this the same way, so the field names, the state strings
 * and the remedy strings here match quest-cli's `QCLI-371` (`opum-ai/quest-cli#266`, merged
 * `30a6846`) with the plugin id swapped from `opum-quest@opum` to `opum-lore@opum`.
 *
 * Pure: this module never spawns. It turns a runtime's {@link AgentPluginListing} (produced by
 * `adapters/agent-plugins.ts`, the only place a runtime CLI is started) into an
 * {@link AgentPluginCheck}. The port it is given may answer synchronously — the off switch's does —
 * and then so does {@link detectLorePlugins}, which is what keeps a run with detection switched off
 * exactly as synchronous as it was before this feature existed.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripAnsiAndControls } from "../errors";
import { inStartedName } from "./command-name";

/** The agent runtimes whose marketplace plugin lore checks. Each is reached only through its own public CLI. */
export type AgentRuntime = "claude" | "codex";

/** One plugin row as the runtime's own list command reports it. `enabled` is absent when the runtime did not report it; it is never inferred. */
export interface ListedAgentPlugin {
  readonly id: string;
  readonly enabled?: boolean;
  readonly version?: string;
  /** The install scope whose row decided this entry, where the runtime has scopes (Claude). */
  readonly scope?: string;
}

/**
 * A runtime's installed plugins, or why they could not be read. An unreadable listing is never an
 * empty one: "no plugins" and "could not ask" are different answers, and only the first may become
 * `not-installed`.
 */
export type AgentPluginListing =
  | { readonly kind: "listed"; readonly plugins: readonly ListedAgentPlugin[] }
  | { readonly kind: "unavailable"; readonly reason: string };

/** What running a plugin update produced: whether every step exited 0, how many did, and what to say about it. */
export interface AgentPluginUpdateOutcome {
  readonly ok: boolean;
  readonly detail: string;
  /**
   * How many of {@link lorePluginUpdateSteps} exited 0 before the run stopped. It is what lets the
   * Codex report say whether the marketplace-wide refresh (step 1) actually happened.
   */
  readonly completed: number;
}

/**
 * Reads a runtime's installed plugins, and updates an installed one. Installing and enabling are
 * deliberately absent: lore prints those commands and never runs them (rulings 19, 21). `list` may
 * answer synchronously; the disabled port does, so the off switch adds no `Promise` to a synchronous
 * run. `update` runs {@link lorePluginUpdateSteps} for `runtime`, and is called only by
 * {@link updateLorePlugin} — so only for an installed plugin, on a call that named its runtime.
 */
export interface AgentPluginPort {
  list(runtime: AgentRuntime): AgentPluginListing | Promise<AgentPluginListing>;
  update(runtime: AgentRuntime, scope: string | undefined, id: string): Promise<AgentPluginUpdateOutcome>;
}

/** The pre-rebrand plugin id, as both runtimes name it: `plugin@marketplace`. Installs made before OCTX-830 carry it. */
export const LORE_PLUGIN_ID = "opum-lore@opum";
/** The rebranded plugin id (OCTX-830). opum-marketplace serves it as the `opum-context` entry. */
export const CONTEXT_PLUGIN_ID = "opum-context@opum";
/**
 * The ids lore recognises, in precedence order (OCTX-843): the rebranded plugin before the legacy
 * one, matching DEC-317's rename direction. Selection is enabled-first, never merely
 * first-present — see {@link choosePluginRow}.
 */
export const PLUGIN_IDS: readonly string[] = [CONTEXT_PLUGIN_ID, LORE_PLUGIN_ID];
/** The id a fresh install should name: the rebranded one, whose marketplace entry lands paired with this support. */
export const INSTALL_PLUGIN_ID = CONTEXT_PLUGIN_ID;
const MARKETPLACE_NAME = "opum";
const MARKETPLACE_REPOSITORY = "opum-ai/opum-marketplace";

/**
 * The four states (ADR Amendment 2, ruling 20), spelled as ruling 24's one shared kebab-case
 * vocabulary. `disabled` is installed with `enabled: false` and is never reported as `installed`,
 * because a disabled plugin's skill does not reach the agent. `not-detectable` means the runtime's
 * own CLI could not be asked (absent, failed, or unparseable) and is never folded into
 * `not-installed`.
 */
export type AgentPluginState = "installed" | "disabled" | "not-installed" | "not-detectable";

/**
 * One runtime's plugin state: `lore init`'s and a bare `lore agents` call's `data.plugins.<runtime>`,
 * and `lore agents --target <runtime>`'s `data.plugin` (ruling 27: the bare field exactly when a
 * target is named).
 */
export interface AgentPluginCheck {
  readonly runtime: AgentRuntime;
  readonly id: string;
  readonly state: AgentPluginState;
  readonly version?: string;
  /** The install scope that decided the state, where the runtime has one (Claude, ruling 26). */
  readonly scope?: string;
  /** Why the state is `not-detectable`. */
  readonly reason?: string;
  /** What to run next. Printed, never executed, by `init` and `--check`. */
  readonly remedy?: string;
  /**
   * The checkout's own Claude settings file that disables the plugin over the listed row (LCLI-765).
   * `claude plugin list --json` reports only the effective `enabled` against the install row's scope,
   * so without this the scope in `remedy` names a row that cannot re-enable it.
   */
  readonly override?: AgentPluginOverride;
}

/** A checkout-local Claude settings file that sets the plugin disabled, and the Claude scope it is. */
export interface AgentPluginOverride {
  readonly scope: "local" | "project";
  /** Repository-relative, forward-slashed. */
  readonly file: string;
}

/**
 * The row whose state lore reports, given every row a runtime listed (OCTX-843, leader ruling):
 *
 * 1. the first ENABLED id in {@link PLUGIN_IDS} — an enabled row serves the skill, so it is the one
 *    a report must describe;
 * 2. only if no id is enabled, the first id with any row — a disabled install is still an install,
 *    and its remedy is the enable command;
 * 3. otherwise undefined: no recognised id is installed.
 *
 * A row counts as enabled unless it says `enabled: false` (ruling 22: an absent `enabled` is never
 * a disabled plugin). Between two ENABLED ids, precedence is {@link PLUGIN_IDS} order: the
 * rebranded id before the legacy one. The per-id lookup takes that id's own first row, which the
 * Claude decoder has already ranked by scope and project precedence.
 */
export function choosePluginRow(plugins: readonly ListedAgentPlugin[]): ListedAgentPlugin | undefined {
  const rowFor = (id: string): ListedAgentPlugin | undefined => plugins.find((plugin) => plugin.id === id);
  for (const id of PLUGIN_IDS) {
    const row = rowFor(id);
    if (row !== undefined && row.enabled !== false) return row;
  }
  for (const id of PLUGIN_IDS) {
    const row = rowFor(id);
    if (row !== undefined) return row;
  }
  return undefined;
}

/** Per-runtime checks, keyed by runtime — the shape of `lore init`'s `data.plugins`. */
export type AgentPluginChecks = Partial<Record<AgentRuntime, AgentPluginCheck>>;

/**
 * The manual update command's plugin report (`lore agents --force`, not `--check`), with quest-cli
 * QCLI-371's field names. `update` is `ran` only for an installed plugin on a call that named its
 * runtime with `--target`; every other case is `not-run`, keeps its remedy, and says why in
 * `updateDetail`. `updateOk` is present exactly when `update` is `ran`.
 */
export interface AgentPluginUpdateReport extends AgentPluginCheck {
  readonly update: "ran" | "not-run";
  readonly updateOk?: boolean;
  readonly updateDetail?: string;
}

/** Per-runtime update reports: a bare `lore agents --force` call's `data.plugins`, every entry `not-run`. */
export type AgentPluginUpdateReports = Partial<Record<AgentRuntime, AgentPluginUpdateReport>>;

/**
 * Whether a scope may be put into a command. A scope is runtime-supplied text going into a command a
 * user may paste into a shell, or that lore itself runs, so only a plain token is ever interpolated
 * (every scope Claude reports — local, project, user, managed, synced — is one). It must START with a
 * letter or digit: a dash-prefixed value such as `--help` or `-x` would be parsed as an option of
 * the runtime's CLI rather than as the scope's value (LORE-96's rule for dash-prefixed argv; LCLI-593
 * review finding a).
 */
function isPlainScope(scope: string | undefined): scope is string {
  return scope !== undefined && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(scope);
}

/**
 * Whether a Claude plugin's deciding scope cannot be named in a command. Ruling 26 (iii): a Claude
 * update names its deciding scope and never touches a row the reported state did not come from. A
 * command without `--scope` acts at Claude's DEFAULT scope, which may be a different row, so where the
 * scope cannot be named lore neither runs nor prints a command (LCLI-593 review finding b).
 */
function claudeScopeUnnamable(runtime: AgentRuntime, scope: string | undefined): boolean {
  return runtime === "claude" && !isPlainScope(scope);
}

/** The remedy, as prose rather than a runnable command, for a Claude plugin whose scope cannot be named. */
export function unnameableScopeRemedy(id: string): string {
  return `the Claude scope that decided this state cannot be named safely in a command, so lore prints none: run \`claude plugin list --json\`, find the ${id} row that applies to this project, and act on it with that row's own --scope`;
}

/**
 * The Claude scope an administrator sets through Claude Code's managed settings (`policySettings`).
 * It decides over every other scope and applies to every project (opum-doc ADR Amendment 6, ruling
 * 28). Claude Code itself refuses to install to it ("Cannot install plugins to managed scope").
 */
export const CLAUDE_MANAGED_SCOPE = "managed";

/**
 * The remedy whenever a Claude `managed` row decided the state, installed or disabled alike (ruling
 * 28). Prose, never a command: the plugin user cannot change a managed setting, so no `claude plugin`
 * command — and never `--scope managed` — is offered. Agreed byte-for-byte with quest-cli (QCLI-381)
 * on 2026-09-26 under ruling (d); quest's differs only in the plugin id. Deliberately ONE string for
 * both states (a per-state variant invites a runnable-looking one) and NO filesystem path (the
 * managed-settings location differs by OS and is unmeasured).
 */
export function managedScopeRemedy(id: string): string {
  return `managed by your Claude Code administrator: ${id} is set in the managed settings, which only an administrator can change`;
}

/**
 * `updateDetail` when an installed plugin's deciding Claude row is `managed`: nothing ran, because a
 * managed row is never updated (ruling 28). quest-cli proposed it for QCLI-381 and lore-cli agreed it
 * byte-for-byte on 2026-09-26 under ruling (d).
 */
export const MANAGED_SCOPE_UPDATE_DETAIL =
  "the deciding row is managed by your Claude Code administrator, so it is never updated";

/** Whether a Claude plugin's deciding row is administrator-managed (ruling 28). */
function claudeScopeManaged(runtime: AgentRuntime, scope: string | undefined): boolean {
  return runtime === "claude" && scope === CLAUDE_MANAGED_SCOPE;
}

/** ` --scope <scope>`, or nothing. */
function scopeFlag(scope: string | undefined): string {
  return isPlainScope(scope) ? ` --scope ${scope}` : "";
}

/**
 * The argv of each step that updates an installed plugin: the ONE source for both the command lore
 * runs ({@link AgentPluginPort.update}) and the command it prints ({@link lorePluginUpdateCommand}),
 * so the two cannot drift. Claude names the deciding scope (ruling 26 iii). Codex has no per-plugin
 * update (codex-cli 0.155.1): refreshing the marketplace and re-adding the plugin is its equivalent,
 * and that refresh covers EVERY plugin the `opum` marketplace serves (ruling 25). A Claude `managed`
 * row has NO steps: it is never updated (ruling 28), so `--scope managed` is never built into argv.
 */
export function lorePluginUpdateSteps(runtime: AgentRuntime, scope: string | undefined, id: string): string[][] {
  if (claudeScopeManaged(runtime, scope)) return [];
  return runtime === "claude"
    ? [["claude", "plugin", "update", id, ...(isPlainScope(scope) ? ["--scope", scope] : [])]]
    : [
        ["codex", "plugin", "marketplace", "upgrade", MARKETPLACE_NAME],
        ["codex", "plugin", "add", id],
      ];
}

/** The command that updates an installed plugin, naming its deciding scope (ruling 26 iii). */
export function lorePluginUpdateCommand(runtime: AgentRuntime, scope: string | undefined, id: string): string {
  return lorePluginUpdateSteps(runtime, scope, id)
    .map((argv) => argv.join(" "))
    .join(" && ");
}

/**
 * Ruling 25: the Codex upgrade's marketplace-wide side effect is said where it happens, in the
 * command's own output, not only in documentation.
 */
export function codexMarketplaceNotice(id: string): string {
  return `\`codex plugin marketplace upgrade ${MARKETPLACE_NAME}\` refreshes every ${MARKETPLACE_NAME} plugin installed in Codex (opum-quest included), not only ${id}`;
}

/**
 * The Codex update's detail, worded by how far it got (LCLI-593 review finding c). The all-plugins
 * notice is said only when the marketplace upgrade actually ran to success: a failed or timed-out
 * upgrade refreshed nothing lore can vouch for. When the upgrade succeeded and the re-add then failed,
 * the refresh of every opum plugin has ALREADY happened, and the detail says so rather than reading as
 * though nothing changed.
 */
function codexUpdateDetail(detail: string, outcome: AgentPluginUpdateOutcome, id: string): string {
  if (outcome.completed < 1) return detail;
  if (outcome.ok) return `${detail}; note: ${codexMarketplaceNotice(id)}`;
  return `${detail}; note: \`codex plugin marketplace upgrade ${MARKETPLACE_NAME}\` had already succeeded, so every ${MARKETPLACE_NAME} plugin installed in Codex (opum-quest included) was refreshed; only re-adding ${id} failed`;
}

/**
 * Runtime-supplied text as one printable line: whitespace (line breaks included) collapsed first,
 * then ANSI escape sequences and control bytes removed. Every field a runtime or a port supplies
 * passes through this before it can reach `--plain` or pretty output (LCLI-592 review, finding 2):
 * a newline would forge a standalone plain record (cli-contract §1.3), and an ESC byte would put
 * ANSI on a stream that must carry none (§6).
 *
 * Exported so the Claude list decoder ranks a row by the SAME scope text this module later compares
 * to `managed` (LCLI-604 review N3): a padded `"managed "` must not rank as an unknown scope in the
 * decoder and then be treated as managed here.
 */
export function printable(text: string): string {
  return stripAnsiAndControls(text.replace(/\s+/g, " ")).replace(/\s+/g, " ").trim();
}

/** The next step for a state, or `undefined` for `not-detectable` (whose `reason` is the next step). */
function remedyFor(
  runtime: AgentRuntime,
  state: AgentPluginState,
  scope: string | undefined,
  id: string,
): string | undefined {
  if (state === "not-installed") {
    return runtime === "claude"
      ? `claude plugin marketplace add ${MARKETPLACE_REPOSITORY} && claude plugin install ${id}`
      : `codex plugin marketplace add ${MARKETPLACE_REPOSITORY} && codex plugin add ${id}`;
  }
  // Ruling 28: a managed row is the administrator's to change, so the user is told that, in prose,
  // ahead of every enable/update command — none of which may name `--scope managed`.
  if ((state === "disabled" || state === "installed") && claudeScopeManaged(runtime, scope)) {
    return managedScopeRemedy(id);
  }
  // An unscoped `claude plugin enable`/`update` would act at Claude's default scope, which may not be
  // the row this state came from (ruling 26 iii), so no command is offered at all.
  if ((state === "disabled" || state === "installed") && claudeScopeUnnamable(runtime, scope)) {
    return unnameableScopeRemedy(id);
  }
  if (state === "disabled") {
    // Codex has no plugin enable command (codex-cli 0.155.1; its --enable/--disable toggle
    // features, not plugins): enablement is this config key, which its own list command reads.
    return runtime === "claude"
      ? `claude plugin enable ${id}${scopeFlag(scope)}`
      : `set enabled = true under [plugins."${id}"] in $CODEX_HOME/config.toml (default ~/.codex/config.toml)`;
  }
  if (state === "installed") {
    return lorePluginUpdateCommand(runtime, scope, id);
  }
  return undefined;
}

/**
 * Classify one runtime's listing. The single place a listing becomes a state.
 *
 * With both plugin ids installed, the report describes the ENABLED one (new before legacy), so an
 * installed-but-disabled `opum-context@opum` never masks a working `opum-lore@opum`; see
 * {@link choosePluginRow}. When no recognised id is installed, the report names the id a fresh
 * install should use, which is also the id its remedy names.
 */
export function checkFromListing(runtime: AgentRuntime, listing: AgentPluginListing): AgentPluginCheck {
  if (listing.kind === "unavailable") {
    return { runtime, id: INSTALL_PLUGIN_ID, state: "not-detectable", reason: printable(listing.reason) };
  }
  const row = choosePluginRow(listing.plugins);
  const id = row?.id ?? INSTALL_PLUGIN_ID;
  const state: AgentPluginState =
    row === undefined ? "not-installed" : row.enabled === false ? "disabled" : "installed";
  const version = row?.version !== undefined ? printable(row.version) : undefined;
  const scope = row?.scope !== undefined ? printable(row.scope) : undefined;
  const remedy = remedyFor(runtime, state, scope, id);
  return {
    runtime,
    id,
    state,
    ...(version ? { version } : {}),
    ...(scope ? { scope } : {}),
    ...(remedy !== undefined ? { remedy } : {}),
  };
}

/** The checkout's Claude settings files, highest precedence first (local > project > user, ruling 28). */
const CLAUDE_OVERRIDE_FILES: readonly AgentPluginOverride[] = [
  { scope: "local", file: ".claude/settings.local.json" },
  { scope: "project", file: ".claude/settings.json" },
];

/** Whether `root`'s settings file sets this plugin to `false`. Unreadable, unparseable or any other value is "no". */
function disablesPlugin(root: string, file: string, id: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, file), "utf8"));
    const enabled = (parsed as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins;
    return enabled !== null && typeof enabled === "object" && enabled[id] === false;
  } catch {
    return false;
  }
}

/**
 * The checkout's own settings file that disables the plugin, or `undefined` (LCLI-765). Claude Code
 * 2.1.309 reports a local or project override as ONE row at the install scope with `enabled: false`,
 * so the file is read here. The first of local, project that disables it wins, as Claude's precedence has it.
 */
export function claudeSettingsOverride(root: string, id: string): AgentPluginOverride | undefined {
  return CLAUDE_OVERRIDE_FILES.find((candidate) => disablesPlugin(root, candidate.file, id));
}

/**
 * A disabled Claude check whose deciding file is the checkout's own: names that file and offers the
 * enable command for ITS scope, since `--scope user` fails against it ("already enabled at user
 * scope", measured 2026-10-25). Applies only to a plain, non-managed row that is disabled and whose
 * scope the file outranks; everything else is returned unchanged.
 */
export function withClaudeSettingsOverride(check: AgentPluginCheck, root: string): AgentPluginCheck {
  if (check.runtime !== "claude" || check.state !== "disabled") return check;
  if (claudeScopeManaged(check.runtime, check.scope) || claudeScopeUnnamable(check.runtime, check.scope)) return check;
  if (check.scope !== "user" && check.scope !== "synced") return check;
  const override = claudeSettingsOverride(root, check.id);
  if (override === undefined) return check;
  return { ...check, override, remedy: `claude plugin enable ${check.id} --scope ${override.scope}` };
}

/**
 * Detect the opum-lore plugin for each runtime through `port`. Read-only (ruling 19). Synchronous
 * when every listing is — the off switch's case — and a `Promise` only when a runtime CLI was
 * actually asked. Runtimes are de-duplicated and keyed, so the result is `init`'s `data.plugins`.
 */
export function detectLorePlugins(
  port: AgentPluginPort,
  runtimes: readonly AgentRuntime[],
  root?: string,
): AgentPluginChecks | Promise<AgentPluginChecks> {
  const unique = [...new Set(runtimes)];
  const listings = unique.map((runtime) => port.list(runtime));
  const build = (resolved: readonly AgentPluginListing[]): AgentPluginChecks => {
    const checks: AgentPluginChecks = {};
    unique.forEach((runtime, index) => {
      const check = checkFromListing(runtime, resolved[index] as AgentPluginListing);
      checks[runtime] = root === undefined ? check : withClaudeSettingsOverride(check, root);
    });
    return checks;
  };
  if (listings.some((listing) => listing instanceof Promise)) {
    return Promise.all(listings).then(build);
  }
  return build(listings as AgentPluginListing[]);
}

/** Why an update did not run: `updateDetail` on a `not-run` report. */
function notRunDetail(check: AgentPluginCheck, runtimeNamed: boolean): string {
  // Ruling 28: checked before the bare-call detail, which would otherwise promise that
  // `--target claude --force` updates a row that no call ever updates. Installed AND disabled
  // (LCLI-608, opum-agent 2026-09-26): the ordinary disabled detail tells the user to enable the
  // plugin and then update, and only an administrator can do either to a managed row.
  if ((check.state === "installed" || check.state === "disabled") && claudeScopeManaged(check.runtime, check.scope)) {
    return MANAGED_SCOPE_UPDATE_DETAIL;
  }
  if (!runtimeNamed) {
    // Rulings 25 and 27: a call naming no runtime is not consent to updating one.
    return `this call named no runtime, so it updates none; \`opum-context agents --target ${check.runtime} --force\` updates this one`;
  }
  switch (check.state) {
    case "disabled":
      return "opum-context agents never enables a disabled plugin; enable it with the remedy, then update";
    case "not-installed":
      return "opum-context agents never installs a plugin; install it with the remedy";
    default:
      return "the plugin state could not be read, so nothing was run";
  }
}

/**
 * The report for a plugin whose update did not run: its check, unchanged (remedy included), marked
 * `not-run` with the reason. `runtimeNamed: false` is a bare `lore agents --force`, which names no
 * runtime and so is consent to updating none (rulings 25, 27). It takes no port, so it CANNOT run
 * anything: the bare path reaches a runtime's update only if someone rewires it to a different
 * function.
 */
export function notRunReport(check: AgentPluginCheck, runtimeNamed: boolean): AgentPluginUpdateReport {
  return { ...check, update: "not-run", updateDetail: notRunDetail(check, runtimeNamed) };
}

/**
 * The manual update command's plugin step for one runtime (ruling 19, second bullet): invoking
 * `lore agents --target <runtime> --force` is consent to updating that runtime's installed plugin,
 * so it runs the update. It is not consent to installing or enabling one (ruling 21), so every other
 * state is only reported, with its remedy, and nothing runs. A call that named no runtime never
 * reaches here: it uses {@link notRunReport}. Synchronous whenever nothing runs, so the off switch's
 * path stays as synchronous as it was.
 */
export function updateLorePlugin(
  port: AgentPluginPort,
  check: AgentPluginCheck,
): AgentPluginUpdateReport | Promise<AgentPluginUpdateReport> {
  // Ruling 21: never install, never enable. Only an installed plugin is updated — and never one whose
  // deciding Claude row is managed (ruling 28): that is reported not-run and nothing is asked of the
  // port, so no `--scope managed` update is ever attempted (Claude Code would refuse it anyway).
  if (check.state !== "installed" || claudeScopeManaged(check.runtime, check.scope)) {
    return notRunReport(check, true);
  }
  if (claudeScopeUnnamable(check.runtime, check.scope)) {
    // Ruling 26 (iii): an update names its deciding scope, and never updates a row the reported state
    // did not come from. A scope that cannot be put into a command cannot be named, so nothing runs,
    // and the check's remedy is already prose rather than an unscoped command (see remedyFor).
    return { ...check, update: "not-run", updateDetail: "the deciding scope could not be named in a command" };
  }
  return port.update(check.runtime, check.scope, check.id).then((outcome): AgentPluginUpdateReport => {
    const { remedy: _remedy, ...rest } = check;
    const detail = printable(outcome.detail);
    return {
      ...rest,
      update: "ran",
      updateOk: outcome.ok,
      updateDetail: check.runtime === "codex" ? codexUpdateDetail(detail, outcome, check.id) : detail,
      // A failed update keeps its command visible so it can be run by hand.
      ...(outcome.ok ? {} : { remedy: lorePluginUpdateCommand(check.runtime, check.scope, check.id) }),
    };
  });
}

/** Continue with `value` whether it arrived synchronously or as a `Promise`, staying synchronous when it did. */
export function thenMaybe<T, R>(value: T | Promise<T>, next: (resolved: T) => R | Promise<R>): R | Promise<R> {
  return value instanceof Promise ? value.then(next) : next(value);
}

/** Whether a plugin entry is an update report (a `--force` run) rather than a bare check. */
function isUpdateReport(check: AgentPluginCheck | AgentPluginUpdateReport): check is AgentPluginUpdateReport {
  return "update" in check;
}

/**
 * An update report's detail as a person reads it. A `not-run` detail is our own static text, so its
 * command is named as the CLI was started (the JSON data keeps the fixed name); a `ran` detail is
 * the runtime CLI's own output and is never renamed.
 */
function printedDetail(report: AgentPluginUpdateReport, detail: string): string {
  return report.update === "not-run" ? inStartedName(detail) : detail;
}

/** The token an update report's outcome renders as in `--plain`: `ran-ok`, `ran-failed`, or `not-run`. */
function updateToken(report: AgentPluginUpdateReport): string {
  if (report.update === "not-run") return "not-run";
  return report.updateOk ? "ran-ok" : "ran-failed";
}

/** What an override file says, once, for `--plain` and the human view alike. */
function overrideSentence(override: AgentPluginOverride, id: string): string {
  return `${override.file} (${override.scope} scope) sets ${id} to disabled, and wins over the user-scope row`;
}

/**
 * The label a plugin check renders as in `--plain`: `plugin-<runtime> <state> <id>`, plus the remedy
 * or reason on its own line, and, on a `--force` run, `plugin-<runtime>-update <outcome>` and its
 * detail.
 */
export function renderPluginPlain(check: AgentPluginCheck | AgentPluginUpdateReport): string[] {
  const lines = [`plugin-${check.runtime} ${check.state} ${check.id}${check.scope ? ` scope=${check.scope}` : ""}`];
  if (check.override !== undefined)
    lines.push(`plugin-${check.runtime}-override ${overrideSentence(check.override, check.id)}`);
  if (check.remedy !== undefined) lines.push(`plugin-${check.runtime}-remedy ${check.remedy}`);
  if (check.reason !== undefined) lines.push(`plugin-${check.runtime}-reason ${check.reason}`);
  if (isUpdateReport(check)) {
    lines.push(`plugin-${check.runtime}-update ${updateToken(check)}`);
    if (check.updateDetail !== undefined)
      lines.push(`plugin-${check.runtime}-update-detail ${printedDetail(check, check.updateDetail)}`);
  }
  return lines;
}

/** The human line for a plugin check. The state string is ruling 24's; the surrounding prose is lore's own. */
export function renderPluginPretty(check: AgentPluginCheck | AgentPluginUpdateReport): string[] {
  const runtimeName = check.runtime === "claude" ? "Claude Code" : "Codex";
  const version = check.version !== undefined ? ` v${check.version}` : "";
  const scope = check.scope !== undefined ? ` (${check.scope} scope)` : "";
  const lines = [`${runtimeName} plugin ${check.id}: ${check.state}${version}${scope}`];
  if (check.reason !== undefined) lines.push(`  ${check.reason}`);
  if (check.override !== undefined) lines.push(`  ${overrideSentence(check.override, check.id)}`);
  // Ruling 19: init/--check print the command that would update an installed plugin, too. A managed
  // row's remedy is not a command at all (ruling 28), so it is not introduced as one.
  if (check.remedy !== undefined) {
    const label = claudeScopeManaged(check.runtime, check.scope)
      ? "note"
      : check.state === "installed"
        ? "to update"
        : "run";
    lines.push(`  ${label}: ${check.remedy}`);
  }
  if (isUpdateReport(check)) {
    const outcome = check.update === "not-run" ? "not run" : check.updateOk ? "ran" : "FAILED";
    lines.push(
      `  update ${outcome}${check.updateDetail !== undefined ? `: ${printedDetail(check, check.updateDetail)}` : ""}`,
    );
  }
  return lines;
}
