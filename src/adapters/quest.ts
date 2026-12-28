/** Quest 0.2 tracker adapter. Quest owns task storage; Lore consumes its pinned JSON CLI contract. */

import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG_REL_PATH } from "../config";
import {
  resolveTrackerBinary,
  startedName,
  TRACKER_BINARY_NAMES,
  tasksName,
  tasksPackage,
  tasksRunAdvice,
} from "../core/command-name";

export { resolveTrackerBinary, TRACKER_BINARY_NAMES };

import { readModuleEnv } from "../core/env";
import { questStatusFlowHints } from "../core/reconcile";
import { type ErrorType, errnoCode, isRefusedStart, LoreError } from "../errors";
import { VERSION } from "../meta";
import type { BacklogComment, BacklogCriterion, BacklogTask, BacklogTaskDetail, ListTasksOptions } from "./backlog";
import { CASE_FOLD_MAP } from "./case-fold-table";
import { dataPath } from "./data-directory";
import {
  hasFile,
  QUEST_BOTH_PRESENT_READ_NOTICE,
  QUEST_DATA_DIRECTORIES,
  QUEST_LEGACY_DATA_DIRECTORY,
  QUEST_NEW_DATA_DIRECTORY,
  type QuestDataDirectoryKind,
  questWorkspaceMarker,
  resolveQuestDataDirectory,
} from "./quest-data-directory";
import { compareSemver, parseSemver } from "./semver";
import { planStart, programRefusal, startRefusal } from "./start-program";
import type { TaskRollupIndex, TaskRollupRow, TrackerAdapter, TrackerCapability } from "./tracker";

export const QUEST_SCHEMA_VERSION = 1;
export const QUEST_TIMEOUT_ENV_VAR = "OPUM_CONTEXT_QUEST_TIMEOUT_MS";
export const DEFAULT_QUEST_TIMEOUT_MS = 30_000;

/** Roots whose both-present notice has already been printed in this process (DEC-317 (a9)). */
const warnedRoots = new Set<string>();

/**
 * N3 (OCTX-899): the canonical spelling of a root for {@link warnedRoots}. Two spellings of one
 * directory (a trailing `/.`, a symlinked path, macOS's `/var` -> `/private/var`) must print the
 * both-present notice once, so the latch keys on the real path; `resolve` is the fallback for a
 * path `realpathSync` cannot read.
 */
function canonicalRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/**
 * The stable discriminator on a pair-version rejection, so a caller can act on THAT failure
 * specifically without matching message text.
 *
 * The rule (LCLI-650; DEC-31 adopting opum-doc ADR ODOC-328,
 * `lock-lore-and-quest-to-their-exact-pair-version-at-runtime`): **lore X runs only against quest X**,
 * compared on the full version. Article 3 clause 1 of the constitution keeps both numbers identical
 * in every release, patches included, so a correct install never trips this. A mismatch FAILS rather
 * than warns — the message names both installed versions and the side to upgrade.
 *
 * It is fatal for `lore init`'s tracker selection for the same reason the old below-the-floor failure
 * was (LCLI-356): a mismatched pair is a pairing that cannot work at all, and no action inside the
 * repository fixes it — the operator must install the other side. The superseded floor
 * (`MIN_QUEST_VERSION`, `quest.version-below-floor`) was a superset of this rule's *acceptance*: a
 * floor let every newer Quest through, which is precisely the mixed-pair running the ADR retires.
 */
export const QUEST_VERSION_PAIR_MISMATCH_CODE = "quest.version-pair-mismatch";

/** Whether `error` is the pair-version rejection {@link QUEST_VERSION_PAIR_MISMATCH_CODE} marks. */
export function isQuestVersionPairMismatch(error: unknown): boolean {
  return (
    error instanceof LoreError &&
    typeof error.input === "object" &&
    error.input !== null &&
    (error.input as { code?: unknown }).code === QUEST_VERSION_PAIR_MISMATCH_CODE
  );
}

/**
 * The refusal for a Quest that is not lore's exact pair version, or `undefined` when the two match.
 *
 * Full-version equality on the raw `quest --version` string (trimmed), so an rc pair matches only
 * its own rc — the staged release (`X-rc.N`) qualifies against its own stage. When the raw strings
 * differ, the "which side is behind" clause orders the semver triples; where only a pre-release
 * suffix differs (`0.11.0` vs `0.11.0-rc.1`) it does not guess and names the exact pair to install.
 * A version that is not a semver at all never guesses either.
 */
function pairVersionMismatch(reported: string, tasksCommand: string = tasksName()): LoreError | undefined {
  if (reported === VERSION) return undefined;
  const message = `the lore ${VERSION} / quest ${reported} pair version requirement is not met: lore ${VERSION} requires quest ${VERSION}`;
  const input = { code: QUEST_VERSION_PAIR_MISMATCH_CODE, lore: VERSION, quest: reported };
  const contextPackage = startedName() === "lore" ? "@opum-ai/lore" : "@opum-ai/context";
  const pairedPackage = tasksPackage(tasksCommand);
  const lore = parseSemver(VERSION);
  const quest = parseSemver(reported);
  if (lore !== null && quest !== null) {
    const order = compareSemver(quest, lore);
    if (order < 0)
      return new LoreError(
        "validation",
        message,
        `upgrade ${tasksCommand} to ${VERSION}: npm install -g ${pairedPackage}@${VERSION}`,
        input,
      );
    if (order > 0)
      return new LoreError(
        "validation",
        message,
        `upgrade ${startedName()} to ${reported}: npm install -g ${contextPackage}@${reported}`,
        input,
      );
  }
  return new LoreError(
    "validation",
    message,
    `install the exact pair: npm install -g ${pairedPackage}@${VERSION} and ${contextPackage}@${VERSION}`,
    input,
  );
}

/** The stable discriminator on an uninitialized-workspace rejection (LCLI-376), mirroring {@link QUEST_VERSION_PAIR_MISMATCH_CODE}. */
export const QUEST_WORKSPACE_NOT_INITIALIZED_CODE = "quest.workspace-not-initialized";
/** The stable discriminator on an UNREADABLE data directory (OCTX-899 N1). */
export const QUEST_DATA_DIRECTORY_UNREADABLE_CODE = "quest.data-directory-unreadable";

/** Whether `error` is the uninitialized-workspace rejection {@link QUEST_WORKSPACE_NOT_INITIALIZED_CODE} marks. */
export function isQuestWorkspaceNotInitializedFailure(error: unknown): boolean {
  return (
    error instanceof LoreError &&
    typeof error.input === "object" &&
    error.input !== null &&
    (error.input as { code?: unknown }).code === QUEST_WORKSPACE_NOT_INITIALIZED_CODE
  );
}

/** Whether `error` is the unreadable-data-directory refusal {@link QUEST_DATA_DIRECTORY_UNREADABLE_CODE} marks. */
export function isQuestDataDirectoryUnreadableFailure(error: unknown): boolean {
  return (
    error instanceof LoreError &&
    typeof error.input === "object" &&
    error.input !== null &&
    (error.input as { code?: unknown }).code === QUEST_DATA_DIRECTORY_UNREADABLE_CODE
  );
}
const QUEST_VERSION_SET_HINT = `Quest ${VERSION} is required`;
/** The version-gate refusal, naming the binary that actually answered (F1 makes that a choice). */
function questVersionGateMessage(binary: string): string {
  return `\`${binary} --version\` did not report a quest version`;
}
/**
 * Env vars an operator or a delegated agent session sets to declare who a Quest write is on
 * behalf of (LCLI-434). Read only at the point of an actual write — `probe`/`statusFlow`/`listTasks`
 * never require them, mirroring Quest's own write-only actor requirement.
 */
export const QUEST_ACTOR_ENV_VAR = "OPUM_CONTEXT_QUEST_ACTOR";
export const QUEST_ACTOR_KIND_ENV_VAR = "OPUM_CONTEXT_QUEST_ACTOR_KIND";
export const QUEST_ACCOUNTABLE_HUMAN_ENV_VAR = "OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN";
/** The stable discriminators {@link resolveActor}'s three rejections mark, for {@link isQuestActorContextFailure}. */
const QUEST_ACTOR_CONTEXT_CODES = new Set([
  "quest.actor-context-required",
  "quest.actor-kind-invalid",
  "quest.accountable-human-required",
]);
/**
 * Whether `error` is one of {@link resolveActor}'s three actor-declaration rejections (LCLI-459).
 * Every one of them is a caller configuration error, identical for every task in a batch — it
 * depends only on the global actor/env context, never on which task is being written — not a
 * genuine per-task write failure. `lore link`/`lore unlink` check this to re-throw the original
 * `validation` error directly instead of folding it into their generic per-task `drift` wrapper
 * (LORE-58's {@link backRefFailure}), matching the shape `lore init --migrate-backlog`'s Quest
 * apply/rollback already had (nothing wraps a single migration write).
 */
export function isQuestActorContextFailure(error: unknown): boolean {
  return (
    error instanceof LoreError &&
    typeof error.input === "object" &&
    error.input !== null &&
    QUEST_ACTOR_CONTEXT_CODES.has((error.input as { code?: unknown }).code as string)
  );
}
const ACTOR_CONTEXT_HINT = `set ${QUEST_ACTOR_ENV_VAR} and ${QUEST_ACTOR_KIND_ENV_VAR} before this command, e.g. ${QUEST_ACTOR_ENV_VAR}=jdoe ${QUEST_ACTOR_KIND_ENV_VAR}=human (add ${QUEST_ACCOUNTABLE_HUMAN_ENV_VAR}=<their id> for kind=delegated-agent), or pass an explicit actor to the Quest adapter's own API`;
/**
 * The remedy for an absent tracker (F1, opum-doc's fidelity check of #75 on ODOC-664). ADR 4's
 * published install is Core and then `opum add tasks`, which is pair-aware; the direct module
 * install is the fallback and is PINNED to this module's version, because the exact pair lock
 * (LCLI-650) would otherwise let `latest` hand the user a Tasks the next command refuses.
 *
 * Exported so `lore init`'s readiness stop and its not-installed summary line give the same
 * remedy as the adapter's refusal, rather than a second copy that can drift.
 */
export const TRACKER_INSTALL_REMEDY =
  "install Opum Core and add Tasks: `npm i -g @opum-ai/core`, then `opum add tasks` " +
  `(or \`npm i -g @opum-ai/tasks@${VERSION}\`)`;
const INSTALL_HINT = TRACKER_INSTALL_REMEDY;
const REQUIRED_COMMANDS = [
  ["manifest", "manifest.registry", false],
  ["version", null, false],
  ["init", "workspace.initialized", true],
  ["migration backlog preview", "migration.backlog-preview", false],
  ["migration backlog apply", "migration.backlog-applied", true],
  ["migration backlog status", "migration.backlog-status", false],
  ["migration backlog rollback", "migration.backlog-rolled-back", true],
  ["task status-flow", "task.status-flow", false],
  ["task list", "task.list", false],
  ["task view", "task.view", false],
  ["search", "task.search", false],
  ["task create", "task.created", true],
  ["task edit", "task.updated", true],
] as const;

export interface QuestSpawnResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}
export type QuestSpawn = (args: readonly string[]) => Promise<QuestSpawnResult>;
export type QuestWorkspaceInitialized = (root: string) => boolean;

/**
 * Who a Quest write is on behalf of (LCLI-434) — mirrors Quest's own `--actor`/`--actor-kind`/
 * `--accountable-human` contract exactly, so a delegated caller's identity and accountable human
 * survive through Lore instead of being flattened to a hardcoded human attribution.
 */
export interface QuestActorContext {
  readonly id: string;
  readonly kind: "human" | "delegated-agent";
  /** Required when `kind` is `"delegated-agent"`; meaningless (and ignored) for `"human"`. */
  readonly accountableHumanId?: string;
}

export interface QuestAdapterOptions {
  readonly binary?: string;
  /**
   * The PATH probe used to pick the binary when {@link binary} is not given. Injectable so the
   * presence order can be tested on every platform without PATH stubs (a `.cmd` stub cannot
   * shadow a `.exe` on Windows); production uses `findProgram`.
   */
  readonly which?: (name: string) => string | null;
  readonly spawn?: QuestSpawn;
  /** Injectable workspace gate; production requires Quest's durable workspace marker. */
  readonly workspaceInitialized?: QuestWorkspaceInitialized;
  /**
   * Where the both-directories read notice goes. Defaults to `process.stderr.write`, which is the
   * CLI's stderr; injectable so a test can capture it without touching the real stream.
   */
  readonly warn?: (line: string) => void;
  /**
   * Explicit actor context for Quest writes. Falls back to `OPUM_CONTEXT_QUEST_ACTOR` /
   * `OPUM_CONTEXT_QUEST_ACTOR_KIND` / `OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN` when omitted; resolved (and
   * validated) only at the point of an actual write, so a caller that never writes never needs it.
   */
  readonly actor?: QuestActorContext;
}

export interface QuestMigrationMapping {
  readonly sourceIdentifier: string;
  readonly sourceFolder: string;
  readonly targetIdentifier: string;
  readonly aliases: readonly string[];
}
/**
 * A source record `--preserve-source-ids` left behind because it belongs to a different id family
 * than the one selected for this run (LCLI-521). Measured against quest 0.7.1: this is what the
 * task that filed LCLI-521 called `survivors` on the strength of the field's name alone. Verified
 * against quest-cli's own source (src/application/migration/backlog-public.ts) rather than trusted:
 * `survivors` is receipt-only idempotency bookkeeping -- which records a resumed/replayed apply
 * still needs to write -- and is present (and non-empty on a normal successful run) regardless of
 * family; it is NOT "left behind". `excluded` is the actual field for that, is PREVIEW-only
 * (mutates nothing), and is present only when `--preserve-source-ids` was requested -- a real
 * two-family repro's default-mode preview never carries it at all. See LCLI-521's task notes for the
 * repro that established this and the exact commands that reproduce it.
 */
export interface QuestMigrationExcludedRecord {
  readonly sourceIdentifier: string;
  readonly family: string;
}
export interface QuestMigrationPreview {
  readonly sourceFingerprint: string;
  readonly digest: string;
  readonly mappings: readonly QuestMigrationMapping[];
  readonly requiresApproval: true;
  /** Preservation mode only (see {@link QuestMigrationExcludedRecord}); absent in default mode. */
  readonly excluded?: readonly QuestMigrationExcludedRecord[];
}
export interface QuestMigrationReceipt {
  readonly schemaVersion: 1;
  readonly kind: "migration.backlog.receipt";
  readonly digest: string;
  readonly sourceFingerprint: string;
  readonly mappings: readonly QuestMigrationMapping[];
  /**
   * Idempotency bookkeeping, not "what got left behind" (see {@link QuestMigrationExcludedRecord}
   * for the field that actually means that). This is the set of target ids that exist as a result of
   * this apply, whether written this run or already present from an earlier resumed/replayed one —
   * on a normal successful run it tracks `mappings` and is never a "some records didn't make it"
   * signal.
   */
  readonly survivors: readonly string[];
  readonly taskFingerprints: Readonly<Record<string, string>>;
  readonly state: "applying" | "applied" | "failed" | "rolled-back";
}
/**
 * Quest's positional-renumbering escape hatch (LCLI-465): `preserveSourceIds` keeps each Backlog
 * record's own literal id instead of Quest's default positional renumbering (which flattens a
 * dotted subtask into a fresh sequential id, and can — Quest's own docs are explicit about this —
 * land that fresh id on a string an unrelated, never-dotted record already holds, refusing the
 * migration with an "Alias collision" error). `sourceFamily` selects which id family to import when
 * preserving ids; Quest requires it whenever `preserveSourceIds` is set, since a Backlog holding
 * more than one family (e.g. LCLI and LORE) imports one family per run.
 *
 * Must be re-supplied identically to `apply` as given to `preview` — Quest's own contract, not a
 * Lore invention — because `apply` re-derives its plan from these options rather than the digest
 * alone; the digest only proves the reviewed preview hasn't drifted since.
 */
export interface QuestBacklogMigrationOptions {
  readonly preserveSourceIds?: boolean;
  readonly sourceFamily?: string;
}

export interface QuestBacklogMigration {
  preview(source: string, options?: QuestBacklogMigrationOptions): Promise<QuestMigrationPreview>;
  apply(source: string, digest: string, options?: QuestBacklogMigrationOptions): Promise<QuestMigrationReceipt>;
  status(digest: string): Promise<QuestMigrationReceipt>;
  rollback(digest: string): Promise<QuestMigrationReceipt>;
}

function timeout(): number {
  const value = Number(readModuleEnv(QUEST_TIMEOUT_ENV_VAR));
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_QUEST_TIMEOUT_MS;
}

/** Narrow a raw actor-kind string, rejecting anything but Quest's own two valid values. */
function isQuestActorKind(value: string): value is QuestActorContext["kind"] {
  return value === "human" || value === "delegated-agent";
}

/**
 * Resolve and validate the actor context for a Quest write (LCLI-434): `options.actor` when given,
 * else the `OPUM_CONTEXT_QUEST_ACTOR`/`OPUM_CONTEXT_QUEST_ACTOR_KIND`/`OPUM_CONTEXT_QUEST_ACCOUNTABLE_HUMAN` env vars.
 * Called once per write, never at adapter construction or for a read-only operation, so a caller
 * that never writes never needs an actor declared at all.
 *
 * @throws LoreError `validation` when no actor id/kind is available, the kind is neither `human`
 *   nor `delegated-agent`, or a `delegated-agent` actor has no accountable human — the write never
 *   reaches Quest with a fabricated or defaulted attribution.
 */
function resolveActor(options: QuestAdapterOptions): QuestActorContext {
  const explicit = options.actor;
  const id = explicit?.id ?? readModuleEnv(QUEST_ACTOR_ENV_VAR);
  const rawKind = explicit?.kind ?? readModuleEnv(QUEST_ACTOR_KIND_ENV_VAR);
  const accountableHumanId = explicit?.accountableHumanId ?? readModuleEnv(QUEST_ACCOUNTABLE_HUMAN_ENV_VAR);
  if (!id || !rawKind)
    throw new LoreError("validation", "Quest write requires an explicit actor declaration", ACTOR_CONTEXT_HINT, {
      code: "quest.actor-context-required",
    });
  if (!isQuestActorKind(rawKind))
    throw new LoreError(
      "validation",
      `Quest actor-kind ${JSON.stringify(rawKind)} is not valid`,
      'use "human" or "delegated-agent"',
      { code: "quest.actor-kind-invalid", kind: rawKind },
    );
  if (rawKind === "delegated-agent" && !accountableHumanId)
    throw new LoreError(
      "validation",
      "a delegated-agent Quest actor requires an accountable human",
      `set ${QUEST_ACCOUNTABLE_HUMAN_ENV_VAR}=<their id> alongside ${QUEST_ACTOR_ENV_VAR}=${id}, or pass accountableHumanId on the actor context`,
      { code: "quest.accountable-human-required", id },
    );
  return rawKind === "delegated-agent" ? { id, kind: rawKind, accountableHumanId } : { id, kind: rawKind };
}

/** Quest's `--actor`/`--actor-kind`[/`--accountable-human`] flags for a resolved {@link QuestActorContext}. */
function actorFlags(actor: QuestActorContext): string[] {
  const flags = ["--actor", actor.id, "--actor-kind", actor.kind];
  if (actor.accountableHumanId !== undefined) flags.push("--accountable-human", actor.accountableHumanId);
  return flags;
}

/**
 * `undefined`/omitted options build zero flags, preserving the default positional-renumbering
 * behavior exactly as before this option existed. Quest itself enforces that `--source-family`
 * accompanies `--preserve-source-ids` (LCLI-465) — this only forwards what the caller supplied,
 * it does not validate the pairing; that's `assertFlagCombinations` in `commands/init.ts`.
 */
function preserveSourceIdsFlags(options: QuestBacklogMigrationOptions | undefined): string[] {
  if (options?.preserveSourceIds !== true) return [];
  const flags = ["--preserve-source-ids"];
  if (options.sourceFamily !== undefined) flags.push("--source-family", safe(options.sourceFamily));
  return flags;
}

/** Bounded argv-only transport; caller data is never interpolated into a shell command. */
export function bunQuestSpawn(root: string, binary = "quest"): QuestSpawn {
  return async (args) => {
    const timeoutMs = timeout();
    const plan = planStart(binary, args, undefined, { cwd: root });
    const child = Bun.spawn([...plan.argv], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      env: plan.env,
      ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timer = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        child.kill();
        reject(
          new LoreError(
            "validation",
            `\`${binary} ${args.join(" ")}\` did not exit within ${timeoutMs}ms and was killed`,
            `raise ${QUEST_TIMEOUT_ENV_VAR} only for a known slow Quest operation`,
            { binary, args: [...args], timeoutMs },
          ),
        );
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([
        Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
        timer,
      ]);
      return { stdout: result[0], stderr: result[1], exitCode: result[2] };
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  };
}

/** This adapter's {@link TrackerAdapter.sourceAdapterVersion} (LCLI-494). */
export const QUEST_SOURCE_ADAPTER_VERSION = "quest-json/1";

/**
 * The stable discriminator on the tracker-unavailable refusal, carried in the error's `input.code`
 * beside `probed` (the ordered names that were looked for), so a caller can act on THAT failure —
 * the tracker cannot be run at all, and nothing was written — without matching message text.
 */
export const TRACKER_UNAVAILABLE_CODE = "tracker.unavailable";

/**
 * Whether `error` is the tracker-unavailable refusal {@link TRACKER_UNAVAILABLE_CODE} marks.
 * Compared on the structured code, never on message text. The refusal is also `not_found`, so a
 * caller deciding "no such task" versus "the tracker cannot be run" must ask this first: a missing
 * binary must not be misread as a missing record (OCTX-961), and Context works without Tasks, so a
 * not-installed tracker is named as such and costs only the task links (OCTX-960).
 */
export function isTrackerUnavailable(error: unknown): boolean {
  return (
    error instanceof LoreError &&
    error.type === "not_found" &&
    typeof error.input === "object" &&
    error.input !== null &&
    (error.input as { code?: unknown }).code === TRACKER_UNAVAILABLE_CODE
  );
}

/**
 * The name attempted when neither binary is present, so the refusal is produced once, at the
 * transport. It is the MODULE, not the legacy alias (F1): at 1.0.0 a new user installs Opum Tasks,
 * and the alias exists only for existing users, so naming `quest` in the refusal would send them
 * to a package ADR 8 retires.
 */
const TRACKER_FALLBACK_BINARY = "opum-tasks";

/** With no name found, one that is there and may not start is attempted, so its refusal is said. */
function fallbackBinary(): string {
  return TRACKER_BINARY_NAMES.find((name) => programRefusal(name) !== null) ?? TRACKER_FALLBACK_BINARY;
}

/**
 * The remedy named when a Quest data directory is not an initialized workspace. A legacy
 * `.quest/` with no `workspace.toml` is NOT a fresh workspace: Tasks 1.0.0's `init` writes
 * `.opum/tasks/`, which turns the tree into "both", where every write is refused — so the hint
 * names `migrate` instead (DEC-317 (a14), mirroring opum-tasks OTSK-661). Only a tree with
 * neither directory is fresh enough for `init`, and a tree that already carries both must be
 * reconciled by hand (`migrate` refuses to merge them).
 */
function notInitializedHint(kind: QuestDataDirectoryKind, tasksCommand: string): string {
  if (kind === "legacy") return `run \`${tasksCommand} migrate\` here to move .quest/ to .opum/tasks/`;
  if (kind === "both") return "reconcile the legacy .quest/ and the new .opum/tasks/ into .opum/tasks/ by hand";
  if (kind === "broken") {
    return `replace the broken ${QUEST_NEW_DATA_DIRECTORY}/ or ${QUEST_LEGACY_DATA_DIRECTORY}/ path with a real directory, then rerun`;
  }
  return `run \`${tasksCommand} init\``;
}

/**
 * N1 (OCTX-899): a stat error other than ENOENT/ENOTDIR from the data-directory probe (EACCES,
 * EPERM, EIO) is a refusal, never a classification. Surface it as a LoreError so the adapter's
 * readiness gate and every read report it, rather than letting a raw Node error escape.
 */
function questDataDirectoryUnreadable(root: string, cause: unknown): LoreError {
  const code = errnoCode(cause);
  return new LoreError(
    code === "EACCES" || code === "EPERM" ? "denied" : "validation",
    `the Quest data directory under ${root} could not be read${code === undefined ? "" : ` (${code})`}`,
    "check the permissions of .opum/tasks/ and .quest/, then rerun",
    { root, code: QUEST_DATA_DIRECTORY_UNREADABLE_CODE, errno: code ?? null },
  );
}

/** The single refusal for a tracker CLI that cannot be started, whichever name was attempted. */
function trackerUnavailable(binary: string): LoreError {
  return new LoreError("not_found", "the tracker CLI is not installed or not on PATH", INSTALL_HINT, {
    code: TRACKER_UNAVAILABLE_CODE,
    binary,
    probed: [...TRACKER_BINARY_NAMES],
  });
}

export function createQuestAdapter(root: string, options: QuestAdapterOptions = {}): TrackerAdapter {
  const foundBinary = options.binary ?? resolveTrackerBinary(options.which);
  const binary = foundBinary ?? fallbackBinary();
  const tasksCommand = tasksName(foundBinary ?? null);
  const spawn = options.spawn ?? bunQuestSpawn(root, binary);
  const workspaceInitialized =
    options.workspaceInitialized ??
    ((workspaceRoot) => {
      // A data directory alone is not a workspace: Quest's marker file must be inside the
      // directory the classification makes active (new preferred, legacy for a legacy-only tree).
      const kind = resolveQuestDataDirectory(workspaceRoot);
      // `hasFile`, not `existsSync`: an EACCES on the marker is an unreadable state, not an
      // absent one (review (a), OCTX-899); assertWorkspace maps the throw to a LoreError.
      return kind !== "none" && hasFile(join(workspaceRoot, questWorkspaceMarker(kind)));
    });
  let capability: Promise<TrackerCapability> | undefined;

  /** The printed hint when no tracker program was found: it names the install first (OCTX-960). */
  function printedHintFor(kind: QuestDataDirectoryKind): string | undefined {
    if (foundBinary !== undefined) return undefined;
    return notInitializedHint(kind, tasksCommand).replace(/^run `\S+ (init|migrate)`/, (_whole, args: string) =>
      tasksRunAdvice(args, null),
    );
  }

  function assertWorkspace(): void {
    let kind: QuestDataDirectoryKind;
    try {
      kind = resolveQuestDataDirectory(root);
      if (!workspaceInitialized(root)) {
        const message =
          kind === "broken"
            ? `the Quest data directory is broken: ${QUEST_NEW_DATA_DIRECTORY}/ or ${QUEST_LEGACY_DATA_DIRECTORY}/ is not a real directory`
            : "Quest workspace is not initialized";
        const input = {
          code: QUEST_WORKSPACE_NOT_INITIALIZED_CODE,
          workspace: join(root, questWorkspaceMarker(kind)),
        };
        throw new LoreError("validation", message, notInitializedHint(kind, tasksCommand), input, printedHintFor(kind));
      }
    } catch (cause) {
      // N1 (OCTX-899): the classifier's non-ENOENT stat errors and any injected readiness
      // failure become a LoreError here; only a LoreError already thrown above passes through.
      if (cause instanceof LoreError) throw cause;
      throw questDataDirectoryUnreadable(root, cause);
    }
    // DEC-317 (a9): surface the both-present state at Context's own seam. Quest prints its own
    // notice, but Context drops its stderr on exit 0, and on a rollup cache hit only the task list
    // is skipped (the probe still spawns --version, manifest and status-flow), so the read would
    // otherwise be silent. A run builds SEVERAL adapters (sync's two reconcile reads; retrieval's
    // stale-index path), so the default path latches by ROOT at module scope.
    //
    // N2 (OCTX-899): the injected-warn path has no per-adapter latch. `probe()` is memoized, so
    // assertWorkspace runs at most once per adapter and a per-adapter latch could never suppress
    // a second notice; the root-keyed latch below is the one that deduplicates across adapters.
    // N3: that latch keys on the canonical root, so two spellings of one directory print once.
    if (kind === "both") {
      if (options.warn !== undefined) {
        options.warn(`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`);
      } else {
        const key = canonicalRoot(root);
        if (!warnedRoots.has(key)) {
          warnedRoots.add(key);
          process.stderr.write(`${QUEST_BOTH_PRESENT_READ_NOTICE}\n`);
        }
      }
    }
  }

  async function invoke(args: readonly string[], _operation: string): Promise<QuestSpawnResult> {
    try {
      return await spawn(args);
    } catch (cause) {
      if (cause instanceof LoreError) throw cause;
      const code = errnoCode(cause);
      if (code === "ENOENT") throw trackerUnavailable(binary);
      const refusal = startRefusal(cause);
      if (refusal !== null) throw new LoreError("not_found", refusal, undefined, { binary, code });
      throw new LoreError(
        code === "EACCES" || code === "EPERM" ? "denied" : "validation",
        `could not start \`${binary}\`${cause instanceof Error ? `: ${cause.message}` : ""}`,
        `ensure the \`${binary}\` binary is executable and on PATH`,
        { binary, code },
      );
    }
  }
  async function run(args: readonly string[], operation: string): Promise<Record<string, unknown>> {
    const result = await invoke(args, operation);
    if (result.exitCode !== 0) throw diagnostic(result, operation);
    let envelope: unknown;
    try {
      envelope = JSON.parse(result.stdout);
    } catch {
      throw drift(operation, "did not print JSON");
    }
    if (!record(envelope)) throw drift(operation, "did not print a JSON envelope object");
    if (envelope.schemaVersion !== QUEST_SCHEMA_VERSION)
      throw drift(operation, `returned schemaVersion ${JSON.stringify(envelope.schemaVersion)}`);
    if (typeof envelope.kind !== "string") throw drift(operation, "did not include an envelope kind");
    if (!Object.hasOwn(envelope, "data")) throw drift(operation, "did not include envelope data");
    return envelope;
  }
  // Resolved once, during the same probe that already reads the manifest -- no extra spawn.
  let ifRevisionSupported = false;

  async function probe(): Promise<TrackerCapability> {
    assertWorkspace();
    const versionResult = await invoke(["--version"], "--version");
    const reported = versionResult.stdout.trim();
    if (versionResult.exitCode !== 0 || !reported)
      throw new LoreError("validation", questVersionGateMessage(binary), QUEST_VERSION_SET_HINT);
    const mismatch = pairVersionMismatch(reported, tasksCommand);
    if (mismatch !== undefined) throw mismatch;
    const version = reported;
    const manifest = await run(["manifest", "--json"], "manifest --json");
    if (manifest.kind !== "manifest.registry")
      throw drift("manifest --json", `returned kind ${JSON.stringify(manifest.kind)}, expected "manifest.registry"`);
    verifyManifest(manifest.data);
    ifRevisionSupported = supportsIfRevision(manifest.data);
    const flow = await run(["task", "status-flow", "--json"], "task status-flow --json");
    if (flow.kind !== "task.status-flow")
      throw drift("task status-flow --json", `returned kind ${JSON.stringify(flow.kind)}, expected "task.status-flow"`);
    statusFlow(flow.data, tasksCommand);
    return { version, schemaVersion: QUEST_SCHEMA_VERSION };
  }
  const ensure = () => (capability ??= probe());
  async function data(args: readonly string[], operation: string, kind: string): Promise<unknown> {
    await ensure();
    const envelope = await run(args, operation);
    if (envelope.kind !== kind)
      throw drift(operation, `returned kind ${JSON.stringify(envelope.kind)}, expected ${JSON.stringify(kind)}`);
    return envelope.data;
  }
  async function taskRollup(): Promise<TaskRollupIndex> {
    const { version } = await ensure();
    const cache = questListCache(root, version);
    const hit = cache.read();
    if (hit !== undefined) return rollupIndex(hit);
    // `--include-archived`: `task view` resolves archived records, so the list must too, or a link to
    // an archived task would render before this change and fail not_found after it.
    const value = await data(
      ["task", "list", "--include-archived", "--json"],
      "task list --include-archived --json",
      "task.list",
    );
    if (!Array.isArray(value)) throw new LoreError("drift", "Quest returned invalid task list", QUEST_VERSION_SET_HINT);
    const items = value.map(rollupItem);
    cache.write(items);
    return rollupIndex(items);
  }
  async function listTasks(opts?: ListTasksOptions): Promise<BacklogTask[]> {
    return list(await data(["task", "list", "--json"], "task list --json", "task.list"), opts);
  }
  return {
    sourceAdapterVersion: QUEST_SOURCE_ADAPTER_VERSION,
    get statusFlowHints() {
      return questStatusFlowHints(tasksCommand, dataPath(root, CONFIG_REL_PATH));
    },
    probe: ensure,
    async statusFlow() {
      return statusFlow(
        await data(["task", "status-flow", "--json"], "task status-flow --json", "task.status-flow"),
        tasksCommand,
      );
    },
    async terminalStatuses() {
      return terminalStatusesField(
        await data(["task", "status-flow", "--json"], "task status-flow --json", "task.status-flow"),
        tasksCommand,
      );
    },
    async pausedStatus() {
      return pausedStatusField(
        await data(["task", "status-flow", "--json"], "task status-flow --json", "task.status-flow"),
      );
    },
    taskRollup,
    async listTasks(opts) {
      return listTasks(opts);
    },
    async viewTask(id) {
      const taskId = safe(id);
      await ensure();
      try {
        const read = detail(await data(["task", "view", taskId, "--json"], "task view --json", "task.view"));
        // A revision is reported only when `editTask` will actually SEND it back as
        // `--if-revision` (LCLI-614 N3): `data` has run the probe, so `ifRevisionSupported` is
        // settled here. A caller can then treat "has a revision" as "this edit is guarded" without
        // knowing the manifest, instead of believing a precondition was asserted when it was dropped.
        if (ifRevisionSupported || read.revision === undefined) return read;
        const { revision: _unsendable, ...unguarded } = read;
        return unguarded;
      } catch (error) {
        if (isTrackerUnavailable(error) || isRefusedStart(error)) throw error;
        if (error instanceof LoreError && error.type === "not_found") return null;
        throw error;
      }
    },
    async searchByLabel(label) {
      return listTasks({ labels: [safe(label)] });
    },
    async searchTasks(query) {
      return list(await data(["search", safe(query), "--json"], "search --json", "task.search"));
    },
    async createTask(input) {
      if (input.milestone !== undefined)
        throw new LoreError(
          "validation",
          "Quest does not support task-to-milestone attachment",
          "omit the milestone or select a tracker backend that supports milestones",
          { milestone: input.milestone },
        );
      if (input.id !== undefined && !/^T-[1-9][0-9]*$/.test(input.id))
        throw new LoreError(
          "validation",
          `Quest 0.2 cannot create task id ${JSON.stringify(input.id)}`,
          "use a canonical T-<positive integer> id; migrating other ids requires an approved reference rewrite policy",
          { id: input.id },
        );
      const args = ["task", "create", safe(input.title), ...actorFlags(resolveActor(options))];
      if (input.id !== undefined) args.push("--id", safe(input.id));
      if (input.description !== undefined) args.push("--description", safe(input.description));
      for (const label of input.labels ?? []) args.push("--label", safe(label));
      for (const doc of input.doc ?? []) args.push("--doc", safe(doc));
      const value = await data([...args, "--json"], "task create", "task.created");
      if (!record(value)) throw new LoreError("drift", "Quest returned invalid created task", QUEST_VERSION_SET_HINT);
      return string(value.id, "created task id");
    },
    // The same resolveActor editTask and createTask call, run before a command writes anything of
    // its own (LCLI-582). It throws exactly the error the first write would, with the same code.
    assertWriteReady() {
      resolveActor(options);
      let kind: QuestDataDirectoryKind;
      try {
        kind = resolveQuestDataDirectory(root);
      } catch (cause) {
        throw questDataDirectoryUnreadable(root, cause);
      }
      if (kind === "both")
        throw new LoreError(
          "drift",
          "the tracker has both .quest/ and .opum/tasks/, so it refuses every write; nothing was written",
          notInitializedHint("both", tasksCommand),
        );
      if (kind === "legacy")
        throw new LoreError(
          "drift",
          "This workspace still uses the legacy .quest/ directory, and this command writes",
          notInitializedHint("legacy", tasksCommand),
          undefined,
          printedHintFor("legacy"),
        );
    },
    async editTask(id, patch) {
      const args = ["task", "edit", safe(id), ...actorFlags(resolveActor(options))];
      if (patch.status) args.push("--status", safe(patch.status));
      for (const label of patch.addLabels ?? []) args.push("--add-label", safe(label));
      for (const label of patch.removeLabels ?? []) args.push("--remove-label", safe(label));
      for (const doc of patch.doc ?? []) args.push("--doc", safe(doc));
      // `ensure()` has already run by the time `data` returns, but the flag is read BEFORE the
      // call below, so probe explicitly first -- otherwise the very first edit of a process would
      // read `ifRevisionSupported` while it is still its pre-probe default.
      await ensure();
      if (patch.ifRevision !== undefined && ifRevisionSupported) {
        args.push("--if-revision", safe(patch.ifRevision));
      }
      await data([...args, "--json"], "task edit", "task.updated");
    },
  };
}

/** Public Quest Backlog migration lifecycle; no Quest storage is read by Lore. */
export function createQuestBacklogMigration(root: string, options: QuestAdapterOptions = {}): QuestBacklogMigration {
  const binary = options.binary ?? resolveTrackerBinary(options.which) ?? fallbackBinary();
  const spawn = options.spawn ?? bunQuestSpawn(root, binary);
  const probe = createQuestAdapter(root, options).probe;
  async function data(args: readonly string[], expectedKind: string): Promise<unknown> {
    await probe();
    let result: QuestSpawnResult;
    try {
      result = await spawn(args);
    } catch (cause) {
      if (cause instanceof LoreError) throw cause;
      const code = errnoCode(cause);
      if (code === "ENOENT") throw trackerUnavailable(binary);
      const refusal = startRefusal(cause);
      if (refusal !== null) throw new LoreError("not_found", refusal, undefined, { binary, code });
      throw new LoreError(
        code === "EACCES" || code === "EPERM" ? "denied" : "validation",
        `could not start \`${binary}\`${cause instanceof Error ? `: ${cause.message}` : ""}`,
        `ensure the \`${binary}\` binary is executable and on PATH`,
        { binary, code },
      );
    }
    if (result.exitCode !== 0) throw diagnostic(result, args.join(" "));
    let envelope: unknown;
    try {
      envelope = JSON.parse(result.stdout);
    } catch {
      throw drift(args.join(" "), "did not print JSON");
    }
    if (
      !record(envelope) ||
      envelope.schemaVersion !== QUEST_SCHEMA_VERSION ||
      envelope.kind !== expectedKind ||
      !Object.hasOwn(envelope, "data")
    )
      throw drift(args.join(" "), `returned an incompatible ${JSON.stringify(expectedKind)} envelope`);
    return envelope.data;
  }
  return {
    async preview(source, migrationOptions) {
      return migrationPreview(
        await data(
          [
            "migration",
            "backlog",
            "preview",
            "--source",
            safe(source),
            ...preserveSourceIdsFlags(migrationOptions),
            "--json",
          ],
          "migration.backlog-preview",
        ),
      );
    },
    async apply(source, digest, migrationOptions) {
      return migrationReceipt(
        await data(
          [
            "migration",
            "backlog",
            "apply",
            "--source",
            safe(source),
            "--digest",
            safe(digest),
            ...preserveSourceIdsFlags(migrationOptions),
            ...actorFlags(resolveActor(options)),
            "--json",
          ],
          "migration.backlog-applied",
        ),
      );
    },
    async status(digest) {
      return migrationReceipt(
        await data(["migration", "backlog", "status", "--digest", safe(digest), "--json"], "migration.backlog-status"),
      );
    },
    async rollback(digest) {
      return migrationReceipt(
        await data(
          [
            "migration",
            "backlog",
            "rollback",
            "--digest",
            safe(digest),
            ...actorFlags(resolveActor(options)),
            "--json",
          ],
          "migration.backlog-rolled-back",
        ),
      );
    },
  };
}

function diagnostic(result: QuestSpawnResult, operation: string): LoreError {
  const text = result.stderr.trim() || result.stdout.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      record(parsed) &&
      validErrorType(parsed.error_type) &&
      typeof parsed.message === "string" &&
      (parsed.hint === undefined || typeof parsed.hint === "string")
    )
      return new LoreError(parsed.error_type, parsed.message, parsed.hint, parsed.input);
  } catch {
    /* Quest also permits human diagnostics. */
  }
  if (/not initialized|workspace/i.test(text))
    return new LoreError(
      "validation",
      `Quest workspace is not available: ${text}`,
      "inspect the Quest workspace configuration",
      {
        operation,
        exitCode: result.exitCode,
      },
    );
  return new LoreError(
    /not[_ ]found/i.test(text) ? "not_found" : "validation",
    `\`quest ${operation}\` failed: ${text || `Quest exited ${result.exitCode}`}`,
    "inspect the Quest diagnostic and correct the workspace or command input",
    { operation, exitCode: result.exitCode },
  );
}
function validErrorType(value: unknown): value is ErrorType {
  return (
    value === "usage" ||
    value === "not_found" ||
    value === "denied" ||
    value === "conflict" ||
    value === "validation" ||
    value === "drift"
  );
}
function drift(operation: string, reason: string): LoreError {
  return new LoreError(
    "drift",
    `\`quest ${operation}\` ${reason}`,
    `${QUEST_VERSION_SET_HINT.replace(" is required", "")} with schemaVersion ${QUEST_SCHEMA_VERSION} is required`,
    { operation },
  );
}
function record(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function safe(value: string): string {
  if (value.startsWith("-"))
    throw new LoreError(
      "validation",
      `cannot send ${JSON.stringify(value)} to Quest: a value beginning with "-" would be parsed as a flag`,
      "rename the value so it does not begin with '-'",
      { value },
    );
  return value;
}
function string(v: unknown, name: string): string {
  if (typeof v !== "string" || !v)
    throw new LoreError("drift", `Quest returned an invalid ${name}`, QUEST_VERSION_SET_HINT);
  return v;
}
function nullableString(v: unknown, name: string): string | null {
  return v === null || v === undefined ? null : string(v, name);
}
function strings(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new LoreError("drift", `Quest returned invalid ${name}`, QUEST_VERSION_SET_HINT);
  return [...v];
}
function statusFlow(value: unknown, tasksCommand: string): readonly string[] {
  return parseStatusFlow(value, tasksCommand).statuses;
}
/** A parsed, validated `quest task status-flow --json` payload (LCLI-633 extended the parse). */
interface ParsedStatusFlow {
  /** The ordered ladder, exactly as Quest reports it. */
  readonly statuses: readonly string[];
  /**
   * The set reconciliation should treat as terminal ("done"): Quest's `terminalStatuses` plus, when
   * the payload carries a `closedStatus` (QCLI-331's second terminal status), that status.
   */
  readonly terminalStatuses: readonly string[];
}
/**
 * The Quest terminal set backing `TrackerAdapter.terminalStatuses()` (LCLI-633): Quest's own
 * `terminalStatuses` plus its `closedStatus`, when reported.
 *
 * `closedStatus` is DETECTED BY KEY PRESENCE, never by a version comparison (the fleet rule — one
 * version string has repeatedly named two byte-sets): a newer Quest that adds the field is accepted
 * on its own declaration, and a Quest that omits the key falls back to `terminalStatuses` alone.
 * Both fields together are accepted exactly when `terminalStatuses` is a subset of `statuses` plus
 * `closedStatus` — quest-cli QCLI-331 shape B (`["Done"]` + `closedStatus: "Closed"`) and QCLI-406's
 * later shape A (`["Done", "Closed"]`). A terminal status outside both is a Quest reporting a
 * status-flow shape THIS lore adapter is not qualified against, so the diagnostic says version
 * MISMATCH rather than pointing at a Quest-version floor the too-new Quest already exceeds.
 */
function terminalStatusesField(value: unknown, tasksCommand: string): readonly string[] {
  return parseStatusFlow(value, tasksCommand).terminalStatuses;
}
function parseStatusFlow(value: unknown, tasksCommand: string): ParsedStatusFlow {
  if (!record(value)) throw new LoreError("drift", "Quest returned invalid task status flow", QUEST_VERSION_SET_HINT);
  const statuses = strings(value.statuses, "task status-flow statuses");
  const terminalStatuses = strings(value.terminalStatuses, "task status-flow terminalStatuses");
  let closedStatus: string | undefined;
  if (Object.hasOwn(value, "closedStatus")) {
    const reported = value.closedStatus;
    if (typeof reported !== "string" || reported.length === 0) {
      throw statusFlowShapeDrift(
        `a closedStatus of ${JSON.stringify(reported)} rather than a status name`,
        tasksCommand,
      );
    }
    closedStatus = reported;
  }
  const accepted = new Set<string>(closedStatus !== undefined ? [...statuses, closedStatus] : statuses);
  for (const terminal of terminalStatuses) {
    if (!accepted.has(terminal)) {
      throw statusFlowShapeDrift(
        `terminal status ${JSON.stringify(terminal)}, which is neither in its status flow nor its closedStatus`,
        tasksCommand,
      );
    }
  }
  return {
    statuses,
    terminalStatuses: [...new Set(closedStatus !== undefined ? [...terminalStatuses, closedStatus] : terminalStatuses)],
  };
}
/**
 * A `task status-flow --json` payload whose shape this adapter does not accept (LCLI-633): Quest
 * declaring a terminal status outside `statuses` with no matching `closedStatus` (or a malformed
 * `closedStatus`) — the signature of a Quest reporting a status-flow contract NEWER than the one
 * this lore adapter is qualified against. The diagnostic must name that mismatch: the old wording
 * ("Quest 0.2.7 or newer is required") told the operator to install a NEWER Quest, which is the
 * opposite of the fix for a too-new Quest.
 */
function statusFlowShapeDrift(detail: string, tasksCommand: string): LoreError {
  const contextPackage = startedName() === "lore" ? "@opum-ai/lore" : "@opum-ai/context";
  const tasksPackage = tasksCommand === "quest" ? "@opum-ai/quest" : "@opum-ai/tasks";
  return new LoreError(
    "drift",
    `Quest returned ${detail} — the installed lore and quest versions are mismatched`,
    `update ${contextPackage} to a version qualified against this ${tasksCommand}'s status-flow shape, or install a version of ${tasksPackage} this ${startedName()} is qualified against`,
    { detail },
  );
}
/**
 * Quest 0.4.0's optional `pausedStatus` field (QCLI-229, LCLI-455): a non-terminal "paused" status
 * (`Blocked`, by Quest's own default) deliberately excluded from `statuses` — Quest's own
 * `LifecyclePolicy` rejects a `pausedStatus` colliding with `statuses`, so a Quest that violates
 * that invariant is drift, not a value this adapter should pass through silently.
 */
function pausedStatusField(value: unknown): string | undefined {
  if (!record(value)) throw new LoreError("drift", "Quest returned invalid task status flow", QUEST_VERSION_SET_HINT);
  if (value.pausedStatus === undefined) return undefined;
  const paused = string(value.pausedStatus, "task status-flow pausedStatus");
  const statuses = strings(value.statuses, "task status-flow statuses");
  if (statuses.includes(paused))
    throw new LoreError(
      "drift",
      "Quest returned a pausedStatus colliding with its own status flow",
      QUEST_VERSION_SET_HINT,
    );
  return paused;
}
/**
 * Whether this Quest's manifest advertises `--if-revision` on `task edit` (QCLI-277).
 *
 * DETECTED BY PRESENCE, NEVER BY A VERSION COMPARISON. The flag arrived in a patch release, and
 * this fleet has repeatedly measured one version string naming two different byte-sets -- so a
 * `>=` test would both miss a Quest that has it and claim it on one that does not. The manifest is
 * the tracker's own statement of what it accepts, which is the thing actually being asked about.
 *
 * The pair lock (LCLI-650) narrows the stakes -- lore X now runs only against quest X -- but does
 * not change the rule: the manifest is the tracker's own statement of what IT accepts, and a version
 * string has repeatedly named two byte-sets in this fleet. Passing an unknown flag unconditionally
 * would still be an external compatibility change, and not one a bug fix gets to make silently.
 */
function supportsIfRevision(manifestData: unknown): boolean {
  if (!record(manifestData) || !Array.isArray(manifestData.commands)) return false;
  const edit = manifestData.commands.find((c) => record(c) && c.name === "task edit");
  if (!record(edit) || !record(edit.parameters)) return false;
  const flags = (edit.parameters as Record<string, unknown>).flags;
  return record(flags) && Object.hasOwn(flags, "--if-revision");
}

function verifyManifest(value: unknown): void {
  if (!record(value) || !Array.isArray(value.commands))
    throw drift("manifest --json", "did not contain a commands array");
  for (const [name, kind, mutates] of REQUIRED_COMMANDS) {
    const command = value.commands.find((candidate) => record(candidate) && candidate.name === name);
    if (
      !record(command) ||
      command.schemaVersion !== QUEST_SCHEMA_VERSION ||
      command.kind !== kind ||
      command.mutates !== mutates
    )
      throw drift("manifest --json", `did not contain the required ${JSON.stringify(name)} command descriptor`);
  }
}
function migrationMappings(value: unknown): QuestMigrationMapping[] {
  if (!Array.isArray(value))
    throw new LoreError("drift", "Quest returned invalid migration mappings", QUEST_VERSION_SET_HINT);
  return value.map((item) => {
    if (!record(item)) throw new LoreError("drift", "Quest returned invalid migration mapping", QUEST_VERSION_SET_HINT);
    return {
      sourceIdentifier: string(item.sourceIdentifier, "migration source identifier"),
      sourceFolder: string(item.sourceFolder, "migration source folder"),
      targetIdentifier: string(item.targetIdentifier, "migration target identifier"),
      aliases: strings(item.aliases, "migration aliases"),
    };
  });
}
function migrationPreview(value: unknown): QuestMigrationPreview {
  if (!record(value) || value.requiresApproval !== true)
    throw new LoreError("drift", "Quest returned invalid Backlog migration preview", QUEST_VERSION_SET_HINT);
  return {
    sourceFingerprint: string(value.sourceFingerprint, "migration source fingerprint"),
    digest: string(value.digest, "migration digest"),
    mappings: migrationMappings(value.mappings),
    requiresApproval: true,
    excluded: migrationExcluded(value.excluded),
  };
}
/**
 * `excluded` is omitted entirely by a default-mode preview (verified against a real two-family
 * repro, LCLI-521) and by any Quest older than the field, so absence is a normal shape, not drift —
 * unlike every other preview/receipt field here, `undefined` is accepted rather than rejected.
 */
function migrationExcluded(value: unknown): readonly QuestMigrationExcludedRecord[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value))
    throw new LoreError("drift", "Quest returned invalid migration exclusions", QUEST_VERSION_SET_HINT);
  return value.map((item) => {
    if (!record(item))
      throw new LoreError("drift", "Quest returned an invalid migration exclusion", QUEST_VERSION_SET_HINT);
    return {
      sourceIdentifier: string(item.sourceIdentifier, "migration exclusion source identifier"),
      family: string(item.family, "migration exclusion family"),
    };
  });
}
function migrationReceipt(value: unknown): QuestMigrationReceipt {
  if (
    !record(value) ||
    value.schemaVersion !== QUEST_SCHEMA_VERSION ||
    value.kind !== "migration.backlog.receipt" ||
    !["applying", "applied", "failed", "rolled-back"].includes(value.state as string) ||
    !record(value.taskFingerprints) ||
    Object.values(value.taskFingerprints).some((fingerprint) => typeof fingerprint !== "string" || !fingerprint)
  )
    throw new LoreError("drift", "Quest returned invalid Backlog migration receipt", QUEST_VERSION_SET_HINT);
  return {
    schemaVersion: 1,
    kind: "migration.backlog.receipt",
    sourceFingerprint: string(value.sourceFingerprint, "migration source fingerprint"),
    digest: string(value.digest, "migration digest"),
    mappings: migrationMappings(value.mappings),
    survivors: strings(value.survivors, "migration survivors"),
    taskFingerprints: value.taskFingerprints as Readonly<Record<string, string>>,
    state: value.state as QuestMigrationReceipt["state"],
  };
}
function criteria(v: unknown, name: string): BacklogCriterion[] {
  const invalid = () => new LoreError("drift", `Quest returned invalid ${name}`, QUEST_VERSION_SET_HINT);
  if (!Array.isArray(v)) throw invalid();
  return v.map((item) => {
    if (!record(item)) throw invalid();
    const { index, text, checked } = item;
    if (typeof text !== "string" || typeof checked !== "boolean") throw invalid();
    if (index !== undefined && (typeof index !== "number" || !Number.isInteger(index) || index < 0)) throw invalid();
    return { text, checked };
  });
}
function comments(v: unknown): BacklogComment[] {
  if (!Array.isArray(v) || v.some((x) => !record(x) || typeof x.body !== "string"))
    throw new LoreError("drift", "Quest returned invalid comments", QUEST_VERSION_SET_HINT);
  return v.map((x) => ({
    author: nullableString(x.author ?? x.authorId, "comment author"),
    createdAt: nullableString(x.createdAt, "comment createdAt"),
    body: x.body as string,
  }));
}
function lineBlock(v: unknown, name: string): string | null {
  if (v === undefined || v === null) return null;
  return strings(v, name).join("\n") || null;
}
function summary(value: unknown): BacklogTask {
  const task = record(value) ? value : {};
  return {
    id: string(task.id, "task id"),
    aliases: strings(task.aliases ?? [], "task aliases"),
    title: string(task.title, "task title"),
    status: string(task.status, "task status"),
    priority: nullableString(task.priority, "task priority"),
    ordinal:
      task.ordinal === null || task.ordinal === undefined
        ? null
        : typeof task.ordinal === "number"
          ? task.ordinal
          : (() => {
              throw new LoreError("drift", "Quest returned an invalid task ordinal", QUEST_VERSION_SET_HINT);
            })(),
    assignees: strings(task.assignees ?? [], "assignees"),
    labels: strings(task.labels ?? [], "labels"),
    milestone: nullableString(task.milestone, "milestone"),
    parentTaskId: nullableString(task.parentId ?? task.parentTaskId, "parent task id"),
    // Unlike Backlog.md, Quest's own `task list --json` already carries BOTH of these per item --
    // documentation (LCLI-374) and dependencies (LCLI-476) -- so neither needs a per-task fetch.
    // Reading `dependencies` here rather than only in `detail()` is the whole of LCLI-476: the
    // projection is built from summaries, so a field absent from this object is absent from every
    // edge, export and traversal downstream, which is why lore saw parenthood and never ordering.
    dependencies: strings(task.dependencies ?? [], "dependencies"),
    documentation: strings(task.documentation ?? [], "documentation"),
  };
}
/** The five fields the rollup reads of a listed record, unvalidated (validation is per looked-up id). */
function rollupItem(value: unknown): Record<string, unknown> {
  const task = record(value) ? value : {};
  return { id: task.id, title: task.title, status: task.status, file: task.file ?? task.path, aliases: task.aliases };
}
function rollupRow(task: Record<string, unknown>): TaskRollupRow {
  return {
    id: string(task.id, "task id"),
    title: string(task.title, "task title"),
    status: string(task.status, "task status"),
    file: nullableString(task.file, "task file"),
  };
}
/**
 * The comparison key Quest's own `findTask` uses (quest-cli's `aliasKey`): Unicode canonical
 * composition, then Unicode DEFAULT case folding. lore must fold a reference the same way, or a
 * non-ASCII id or alias can match on one read path and miss -- or fail to be ambiguous -- on the
 * other. Quest compares `aliasKey(id)`/`aliasKey(alias)` against `aliasKey(reference)`, so BOTH the
 * indexed id/alias and the requested reference go through here.
 *
 * JavaScript has no built-in case fold, and `String.prototype.toLowerCase()` is NOT a substitute: it
 * performs lowercase MAPPING, whose result varies by Bun generation (the pinned CI bun, Unicode 15.x,
 * folds fewer code points than a local Bun on Unicode 17). So this folds each code point through the
 * FULL fold map {@link CASE_FOLD_MAP}, generated from `unicode-case-folding@1.1.1` -- the exact
 * library quest-cli's `aliasKey` calls -- and applies NO `toLowerCase` fallback. A code point absent
 * from the map folds to itself, which is the library's own semantics. Both halves of the pair share
 * this one table; a change to it is a pair change. Only lore's half is pinned today: the digest pin in
 * `test/lcli791-quest-rollup.test.ts` fails if lore's table moves, and quest has no pin of its own yet.
 * `scripts/gen-case-fold-table.mjs`
 * re-derives the table and differentially checks it against the library (not wired into CI).
 *
 * The one input Quest validates that this does not is an EMPTY reference: quest's `aliasKey` rejects
 * it, lore treats it as a miss (a linked concept is not a task id).
 */
export function referenceKey(reference: string): string {
  let key = "";
  for (const char of reference.normalize("NFC")) key += CASE_FOLD_MAP.get(char) ?? char;
  return key;
}

/** How many malformed-record ids the "no comparable alias content" drift names before summarising the rest. */
const MALFORMED_ALIAS_ID_LIMIT = 8;

/**
 * Index listed records by every id they answer to, mirroring how `viewTask` resolves a reference.
 * Quest's own `findTask` refuses a reference that matches the id or an alias of MORE than one record
 * (`task_reference_ambiguous`), and `task list` runs no uniqueness validation, so the index does the
 * same instead of choosing a winner: a lookup that matches two records throws, even across `tasks/`,
 * `completed/` and `archive/`. Records the rollup never looks up are never validated, so one malformed
 * record nothing links cannot fail the rollup.
 *
 * A malformed `aliases` value is treated by what can still be COMPARED (LCLI-791 review F7):
 *  - a STRING, or the string ELEMENTS of an array, are indexed by their reference key like any
 *    well-formed alias. A reference that matches one is drift at lookup -- the match-time `strings()`
 *    validation the per-task path also runs -- while a reference that matches none is `not_found`,
 *    because a string reference can never equal a non-string element. An unrelated miss stays a truth
 *    rather than a blanket failure caused by some other record.
 *  - a NON-STRING, NON-ARRAY value (number, object, boolean) has no string content to compare, so a
 *    reference that misses cannot be ruled out as one of its aliases. That is the ONE malformed shape
 *    a miss drifts on instead of answering `not_found`, naming the records (deduped and capped).
 *    Quest itself fails the WHOLE load for a malformed `aliases` value, so a real quest's per-task
 *    view fails for EVERY reference, not only one that record's aliases could have matched.
 * `aliases` absent or `null` is no aliases, exactly as the per-task reader's `?? []` treats it.
 */
function rollupIndex(items: readonly Record<string, unknown>[]): TaskRollupIndex {
  const byReference = new Map<string, Record<string, unknown>[]>();
  // Records whose `aliases` value is neither a string, an array nor absent: no alias content to
  // compare. Deduped (a repeated id must not be listed twice) and capped at render. Consulted only on
  // a MISS.
  const unparseableAliasIds = new Set<string>();
  const add = (reference: string, item: Record<string, unknown>) => {
    const key = referenceKey(reference);
    const held = byReference.get(key);
    if (held === undefined) byReference.set(key, [item]);
    // A record whose alias repeats its own id is ONE match, exactly as `findTask` counts it.
    else if (!held.includes(item)) held.push(item);
  };
  for (const item of items) {
    if (typeof item.id === "string") add(item.id, item);
    const aliases = item.aliases;
    if (aliases === undefined || aliases === null) continue; // absent, as `summary()`'s `?? []` reads it
    // Index whatever string content is comparable; a matching reference then resolves to THIS record,
    // where the match-time validation below raises the per-task path's own drift.
    if (typeof aliases === "string") add(aliases, item);
    else if (Array.isArray(aliases)) {
      for (const alias of aliases) if (typeof alias === "string") add(alias, item);
    } else unparseableAliasIds.add(typeof item.id === "string" ? item.id : String(item.id));
  }
  return {
    lookup(id) {
      const key = referenceKey(safe(id)); // the same refusal a per-task read of a "-"-led id raised
      const matches = byReference.get(key) ?? [];
      if (matches.length > 1)
        throw new LoreError(
          "conflict",
          `task reference "${id}" is ambiguous (task_reference_ambiguous): it matches ${matches.length} records`,
          "reference the task by a unique id; quest reports the same refusal for `task view`",
          { taskId: id, matches: matches.map((match) => match.id) },
        );
      const item = matches[0];
      if (item === undefined) {
        // Only a record with NO comparable alias content can land here and still be a possibility; the
        // per-task path rejects it as drift, so answer drift rather than `not_found`.
        if (unparseableAliasIds.size > 0) {
          const ids = [...unparseableAliasIds];
          const shown = ids
            .slice(0, MALFORMED_ALIAS_ID_LIMIT)
            .map((record) => `"${record}"`)
            .join(", ");
          const rest =
            ids.length > MALFORMED_ALIAS_ID_LIMIT ? ` and ${ids.length - MALFORMED_ALIAS_ID_LIMIT} more` : "";
          throw new LoreError(
            "drift",
            `Quest returned invalid task aliases for ${shown}${rest}; ` +
              `the reference "${id}" cannot be resolved against a record the tracker failed to parse`,
            QUEST_VERSION_SET_HINT,
          );
        }
        return undefined;
      }
      // The per-task path validated aliases too (summary()), so a matched record with a malformed
      // aliases field raises the same drift here -- a string-valued field and a mixed array included.
      strings(item.aliases ?? [], "task aliases");
      return rollupRow(item);
    },
  };
}

/** The cache key: it names lore's version, quest's version and the `.quest` tree digest. Exported for its test. */
export function questListCacheKey(parts: {
  readonly loreVersion: string;
  readonly questVersion: string;
  readonly treeDigest: string;
}): string {
  return createHash("sha256")
    .update(`lore ${parts.loreVersion} quest ${parts.questVersion}\0${parts.treeDigest}`)
    .digest("hex");
}

/**
 * The digest of every file under the Quest data directories that exist (path and bytes), so any
 * task edit, add, move or removal changes the cache key, and so does a different lore or quest.
 * When both the new and the legacy layout are present, BOTH are hashed: a change in either
 * invalidates the cache rather than being silently ignored, leaving Quest to report the state.
 */
export function questTreeDigest(root: string): string | undefined {
  const directories = QUEST_DATA_DIRECTORIES.filter((directory) => existsSync(join(root, directory)));
  if (directories.length === 0) return undefined;
  try {
    const hash = createHash("sha256");
    for (const directory of directories) {
      const tree = join(root, directory);
      const files = (readdirSync(tree, { recursive: true, withFileTypes: true }) as Dirent[])
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort();
      for (const path of files)
        hash
          .update(`${directory}/${path.slice(tree.length + 1)}\0`)
          .update(readFileSync(path))
          .update("\0");
      hash.update(`\0${directory}\0`);
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * The cross-run cache for the rollup list (LCLI-791): `<root>/.lore/cache/quest/task-list.json`,
 * holding the listed records and the key they were read under. The key is a hash of lore's version,
 * quest's version and {@link questTreeDigest}'s digest of the Quest data directories, so any task
 * edit, add, move or removal is a different key, and so is a different lore or quest. Reading the
 * tree costs file reads but no spawn, which is the cost this exists to remove. Every failure here
 * (unreadable tree, missing, corrupt or unwritable cache file) is a miss, never an error. A cache
 * that parses and holds the matching key but a malformed record for a LINKED id raises the same
 * drift the uncached read would, since records are validated lazily; only tampering reaches it.
 *
 * A write is skipped unless the tree still hashes to the key it was read under: a quest write that
 * lands during the list would otherwise leave post-write records under the pre-write key, to be
 * served as current if the tree later returns byte for byte to the old one (a git restore).
 */
function questListCache(root: string, questVersion: string) {
  const file = join(root, dataPath(root, ".lore/cache/quest/task-list.json"));
  function treeKey(): string | undefined {
    const treeDigest = questTreeDigest(root);
    if (treeDigest === undefined) return undefined;
    return questListCacheKey({ loreVersion: VERSION, questVersion, treeDigest });
  }
  const key = treeKey();
  return {
    read(): readonly Record<string, unknown>[] | undefined {
      if (key === undefined) return undefined;
      try {
        const cached: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (!record(cached) || cached.key !== key || !Array.isArray(cached.items)) return undefined;
        return cached.items.map(rollupItem);
      } catch {
        return undefined;
      }
    },
    write(items: readonly Record<string, unknown>[]): void {
      if (key === undefined || treeKey() !== key) return;
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(tmp, JSON.stringify({ key, items }));
        renameSync(tmp, file);
      } catch {
        try {
          unlinkSync(tmp);
        } catch {}
      }
    },
  };
}
function list(value: unknown, opts?: ListTasksOptions): BacklogTask[] {
  if (!Array.isArray(value)) throw new LoreError("drift", "Quest returned invalid task list", QUEST_VERSION_SET_HINT);
  return value
    .map(summary)
    .filter(
      (task) =>
        (opts?.status === undefined || task.status === opts.status) &&
        (opts?.labels ?? []).every((label) => task.labels.includes(label)),
    );
}
function detail(value: unknown): BacklogTaskDetail {
  if (!record(value)) throw new LoreError("drift", "Quest returned invalid task detail", QUEST_VERSION_SET_HINT);
  const task = summary(value);
  const subtasks = value.subtasks ?? [];
  if (
    !Array.isArray(subtasks) ||
    subtasks.some((x) => !record(x) || typeof x.id !== "string" || typeof x.title !== "string")
  )
    throw new LoreError("drift", "Quest returned invalid subtasks", QUEST_VERSION_SET_HINT);
  return {
    ...task,
    // Optional by CONTRACT, not by defensiveness: a Quest that does not emit `revision` simply
    // yields undefined, and the optimistic-concurrency precondition is then skipped rather than
    // failing the read (LCLI-522).
    ...(typeof value.revision === "string" && value.revision !== "" ? { revision: value.revision } : {}),
    file: nullableString(value.file ?? value.path, "task file"),
    reporter: nullableString(value.reporter, "reporter"),
    createdAt: nullableString(value.createdAt, "createdAt"),
    updatedAt: nullableString(value.updatedAt, "updatedAt"),
    // `dependencies` comes from `summary()` above, which now reads it (LCLI-476).
    references: strings(value.references ?? [], "references"),
    documentation: strings(value.documentation ?? [], "documentation"),
    modifiedFiles: strings(value.modifiedFiles ?? [], "modifiedFiles"),
    subtasks: subtasks.map((x) => ({ id: x.id as string, title: x.title as string })),
    acceptanceCriteria: criteria(value.acceptanceCriteria ?? [], "acceptanceCriteria"),
    definitionOfDone: criteria(value.definitionOfDone ?? [], "definitionOfDone"),
    description: nullableString(value.description, "description"),
    implementationPlan: lineBlock(value.plan, "plan"),
    implementationNotes: lineBlock(value.implementationNotes, "implementationNotes"),
    finalSummary: nullableString(value.finalSummary, "finalSummary"),
    comments: comments(value.comments ?? []),
  };
}
