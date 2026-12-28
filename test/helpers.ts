import { expect } from "bun:test";
import { rmSync } from "node:fs";
import type {
  BacklogAdapter,
  BacklogCapability,
  BacklogTask,
  BacklogTaskDetail,
  EditTaskPatch,
  ListTasksOptions,
} from "../src/adapters/backlog";
import { BACKLOG_SOURCE_ADAPTER_VERSION, DEFAULT_STATUS_FLOW } from "../src/adapters/backlog";
import { isQuestActorContextFailure } from "../src/adapters/quest";
import { type Concept, idFromPath } from "../src/core/concept";
import { type OkfVersion, SUPPORTED_OKF_VERSIONS } from "../src/core/okf-version";
import { BACKLOG_STATUS_FLOW_HINTS } from "../src/core/reconcile";
import type { Writer } from "../src/errors";
import { LoreError } from "../src/errors";
import type { GitSpawn, GitSpawnResult } from "../src/state";

/**
 * Build a minimal valid {@link Concept} at a bundle-relative path, defaulting `frontmatter.type` to
 * "Reference" — shared by `indexes.test.ts` and `reconcile-shared.test.ts`, which both only need a
 * `Concept` shape (id/path/frontmatter/body), never a specific `type`'s own semantics.
 */
export function concept(path: string, frontmatter: Record<string, unknown> = {}): Concept {
  const fm = { type: "Reference", ...frontmatter };
  return { id: idFromPath(path), path, type: String(fm.type), frontmatter: fm, body: "" };
}

/**
 * Make this process support OKF 0.3 as a declared version, and return the function that takes it back.
 * No release supports 0.3 yet, so a bundle that declares it on disk is read as 0.2; with this a test
 * reaches a whole command with 0.3 input. Call the result in `afterEach`, or every later file sees 0.3.
 */
export function supportOkf03(): () => void {
  const supported = SUPPORTED_OKF_VERSIONS as OkfVersion[];
  if (supported.includes("0.3")) return () => {};
  supported.push("0.3");
  return () => {
    supported.splice(supported.indexOf("0.3"), 1);
  };
}

/**
 * Run `git <args>` in `cwd` via a real subprocess, throwing if it exits non-zero. The shared
 * real-git test setup helper — `git-adapter.test.ts`, `state.test.ts`, and `sync.test.ts` each
 * defined a byte-for-byte copy of this before it was hoisted here.
 */
export function gitRun(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
}

/** A successful {@link GitSpawnResult} (exit 0) carrying `stdout`; the building block of the scripted git fakes below. */
export function gitOk(stdout: string): GitSpawnResult {
  return { exitCode: 0, stdout, stderr: "" };
}

/**
 * Build a `git status --porcelain=v1 -z --branch --no-ahead-behind` answer the way real git prints
 * it (OCTX-970): the `## <branch>` header record FIRST, NUL-terminated like every record, then one
 * NUL-terminated record per entry. An answer without the header is a lost one — never "a clean
 * tree, nothing to commit" — so every scripted status answer in the suite goes through this.
 */
export function porcelainStatusAnswer(entries: readonly string[] = [], branch = "main"): string {
  return `${[`## ${branch}`, ...entries].join("\0")}\0`;
}

/**
 * A scripted {@link GitSpawn} reporting a **clean** `backlog/` — every call resolves exit-0 with
 * empty stdout, except `git status`, answered with the `## main` header record of a clean tree (an
 * answer without it is a lost one, never "a clean tree", OCTX-970). `commitBacklogIfDirty` then
 * finds nothing dirty and never runs `add`/`commit`. Records every call's args on `.calls` for
 * assertions. Shared by `sync`/`link`/`rename` tests, all of which inject a fake git seam rather
 * than shelling a real subprocess.
 */
export function cleanGitSpawn(): GitSpawn & { calls: string[][] } {
  const calls: string[][] = [];
  const spawn = (async (args: readonly string[]): Promise<GitSpawnResult> => {
    calls.push([...args]);
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) return gitOk("true\n");
    if (args[0] === "status") return gitOk(porcelainStatusAnswer());
    return gitOk("");
  }) as GitSpawn & { calls: string[][] };
  spawn.calls = calls;
  return spawn;
}

/**
 * A scripted {@link GitSpawn} reporting **one dirty** `backlog/` file, then succeeding `add`/`commit`.
 * Mirrors `commitBacklogIfDirty`'s call sequence: `git rev-parse --show-prefix` (answered `""` — not
 * a nested bundle; the combined work-tree probe is answered `true`), `git status` (identified by
 * inspecting `args[0]`, answered with the `## main` header record followed by the given `-z`/
 * NUL-terminated porcelain entry, regardless of call position), then `add`/`commit` succeed.
 * Records every call's args on `.calls`.
 */
export function dirtyGitSpawn(porcelainEntry: string): GitSpawn & { calls: string[][] } {
  const calls: string[][] = [];
  const spawn = (async (args: readonly string[]): Promise<GitSpawnResult> => {
    calls.push([...args]);
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) return gitOk("true\n");
    return args[0] === "status" ? gitOk(porcelainStatusAnswer([porcelainEntry])) : gitOk("");
  }) as GitSpawn & { calls: string[][] };
  spawn.calls = calls;
  return spawn;
}

/**
 * Like {@link dirtyGitSpawn} but the `commit` call FAILS (exit 1, a rejected pre-commit hook) —
 * every earlier call (`rev-parse`, `status`, `add`) still succeeds. Exercises
 * `commitBacklogFiles`'s capture of a `drift` git failure into the report: `link`/`unlink`/`rename`
 * still emit their per-task report and exit `drift`, rather than throwing before the report is built.
 */
export function failingCommitGitSpawn(porcelainEntry: string): GitSpawn & { calls: string[][] } {
  const calls: string[][] = [];
  const spawn = (async (args: readonly string[]): Promise<GitSpawnResult> => {
    calls.push([...args]);
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) return gitOk("true\n");
    if (args[0] === "status") return gitOk(porcelainStatusAnswer([porcelainEntry]));
    if (args[0] === "commit") return { exitCode: 1, stdout: "", stderr: "hook rejected" };
    return gitOk("");
  }) as GitSpawn & { calls: string[][] };
  spawn.calls = calls;
  return spawn;
}

/**
 * A capturing {@link Writer} for tests: it records every `write` so a test can
 * assert the exact bytes a stream received without touching the real process
 * streams. Shared by the errors and output suites (and future command suites) so
 * there is one fake to evolve, not a copy per file.
 *
 * - `text()` — the joined output verbatim; use it whenever blank-line position or
 *   exact whitespace matters.
 * - `lines()` — split on `\n` with blanks dropped; a convenience for "which
 *   non-empty lines were written", not a substitute for an exact `text()` check.
 */
export function capture(): Writer & { text(): string; lines(): string[] } {
  const chunks: string[] = [];
  return {
    write(s: string): void {
      chunks.push(s);
    },
    text(): string {
      return chunks.join("");
    },
    lines(): string[] {
      return chunks.join("").split("\n").filter(Boolean);
    },
  };
}

/**
 * Assert `fn` throws a {@link LoreError} of `type`, returning it for further assertions (e.g. its
 * `message`/`hint`/`input`). Throws if `fn` returns normally instead of throwing. Hoisted here after
 * being duplicated byte-for-byte across `context.test.ts`, `graph.test.ts`, `help.test.ts`,
 * `instructions.test.ts`, `query.test.ts`, and `consumer-scaffold.test.ts` — the same precedent as
 * {@link gitRun}'s own hoisting.
 */
export function expectError(type: LoreError["type"], fn: () => unknown): LoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(LoreError);
    expect((err as LoreError).type).toBe(type);
    return err as LoreError;
  }
  throw new Error(`expected a ${type} LoreError, but it returned`);
}

/** A recorded `editTask` call, for assertions. */
export interface EditCall {
  readonly id: string;
  readonly patch: EditTaskPatch;
}

/** Build a minimal {@link BacklogTaskDetail}, overriding only the fields a test cares about. */
export function makeTask(id: string, overrides: Partial<BacklogTaskDetail> = {}): BacklogTaskDetail {
  return {
    id,
    title: `Title for ${id}`,
    status: "To Do",
    priority: null,
    ordinal: null,
    assignees: [],
    labels: [],
    milestone: null,
    parentTaskId: null,
    file: `backlog/tasks/${id.toLowerCase()} - title.md`,
    reporter: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: null,
    dependencies: [],
    references: [],
    documentation: [],
    modifiedFiles: [],
    subtasks: [],
    acceptanceCriteria: [],
    definitionOfDone: [],
    description: null,
    implementationPlan: null,
    implementationNotes: null,
    finalSummary: null,
    comments: [],
    ...overrides,
  };
}

/** Project a full {@link BacklogTaskDetail} down to the {@link BacklogTask} summary subset `listTasks` returns (no `file` — upstream's summary carries no path; only `task view` does). */
function toSummary(task: BacklogTaskDetail): BacklogTask {
  return {
    id: task.id,
    // Quest's list carries aliases; a fixture that declares them must reach the summary, or a test
    // of alias-aware classification (LCLI-809) would read a list that cannot hold the alias.
    ...(task.aliases === undefined ? {} : { aliases: task.aliases }),
    title: task.title,
    status: task.status,
    priority: task.priority,
    ordinal: task.ordinal,
    assignees: task.assignees,
    labels: task.labels,
    milestone: task.milestone,
    parentTaskId: task.parentTaskId,
    // Carried on the summary since LCLI-476 — a backend whose list exposes it (Quest) projects real
    // dependency edges. This helper projects whatever the fixture declares, so a test can exercise
    // the Quest-shaped case; Backlog.md's own adapter still hard-codes [] because its list has none.
    dependencies: task.dependencies,
    documentation: task.documentation,
  };
}

/**
 * A minimal Story with `tasks:` and an already-present (empty) managed task block — shared by
 * `sync.test.ts` and `check.test.ts`, which both reconcile against the exact same doc shape. It
 * carries the Story's required `## Acceptance criteria` section (LCLI-606) and a `summary`
 * (LCLI-691), because `lore check` enforces required sections for every type AND now reports the
 * Tier-3 frontmatter lint — and a drift fixture must fail only for its drift.
 */
export function storyDoc(title: string, taskIds: readonly string[], status?: string): string {
  const tasksYaml = taskIds.map((t) => `\n  - ${t}`).join("");
  const statusLine = status !== undefined ? `status: ${status}\n` : "";
  return (
    `---\ntype: Story\ntitle: ${title}\nsummary: A ${title} story.\n${statusLine}tasks:${tasksYaml}\n---\n` +
    `# ${title}\n\n## Acceptance criteria\n\n- It works.\n\n<!-- lore:tasks:begin -->\n<!-- lore:tasks:end -->\n`
  );
}

/**
 * An in-memory {@link BacklogAdapter} fake: `viewTask` reads a seeded map (case-insensitive),
 * `listTasks` returns the seed as summaries (honoring the `status`/`labels` filters like the real
 * adapter), `editTask` mutates it and records the call. `probe` is **not implemented by default** — it
 * throws on any call, so `link.test.ts`/`rename.test.ts` keep their implicit guard that those commands
 * never probe Backlog; only a caller that opts in (`opts.probe`) makes it resolve or fail. Shared by
 * `link.test.ts`, `rename.test.ts`, `tasks.test.ts`, and `orphans.test.ts`, so there is one fake to
 * evolve, not a copy.
 *
 * @param opts.probe `"ok"` makes `probe` resolve to a `--json`-capable verdict (`lore rollup`/`orphans`
 *   probe up front); an `Error` makes it reject (to exercise the capability-failure path). Omitted →
 *   `probe` throws "not implemented" like the other unused methods.
 * @param opts.listTasks `"ok"` makes `listTasks` return the seeded summaries (honoring the
 *   `status`/`labels` filters, like the real adapter); an `Error` makes it reject (the snapshot-read
 *   drift path `lore orphans` propagates). Omitted → `listTasks` throws "not implemented", preserving
 *   the loud guard that a command NOT expected to take a full Backlog snapshot (link/rename/tasks)
 *   fails visibly if it ever starts.
 * @param opts.bulkListDrops (LCLI-375) ids `listTasks` silently omits from its BARE (no `status`
 *   filter) call, while `viewTask` still resolves them normally — the exact shape of Quest
 *   0.2.7-0.3.0's terminal-status bug (QCLI-165, fixed in 0.3.1): the bulk snapshot is an incomplete
 *   existence oracle, but per-task resolution is not. Only applies when no `status` filter is passed
 *   (a filtered call is a different code path this option does not touch); case-insensitive.
 */
export function fakeAdapter(
  seed: readonly BacklogTaskDetail[],
  opts: {
    poisonEdits?: readonly string[];
    poisonViews?: readonly string[];
    probe?: "ok" | Error;
    listTasks?: "ok" | Error;
    bulkListDrops?: readonly string[];
    /** Thrown by every `editTask` call, regardless of id — mirrors a real actor-context failure (LCLI-459), identical for every task in a batch. */
    editTaskThrows?: LoreError;
    /**
     * Reject the first N `editTask` calls PER TASK with a `conflict` LoreError, then behave
     * normally (LCLI-522). Models a competing writer that wins the race a bounded number of times,
     * which is the only way to tell a retry that converges from one that does not.
     */
    editTaskConflictsFirst?: number;
    /**
     * Fail a `removeLabels` entry that matches no stored label EXACTLY with a `validation`
     * LoreError, as Quest has since QCLI-297 (0.8.0) — a loud miss, not a no-op (LCLI-614).
     */
    strictRemovals?: boolean;
    /**
     * Reject the first `times` `editTask` calls PER TASK with `error` (a `validation` LoreError),
     * the way quest 0.10.0 answers a stale `--if-revision` whose removal target is already gone
     * (LCLI-614). With `competingWrite`, another write lands first: the stored record is replaced by
     * `competingWrite(record)` and its `revision` bumped EVEN IF `competingWrite` changes nothing —
     * Quest's revision is WORKSPACE-WIDE, so `competingWrite: (t) => t` models an unrelated write to
     * some other task, which moves this task's revision without touching its content (SF1).
     * Without `competingWrite`, the record and its revision are untouched.
     */
    editTaskValidation?: {
      readonly times: number;
      readonly error: LoreError;
      readonly competingWrite?: (task: BacklogTaskDetail) => BacklogTaskDetail;
    };
  } = {},
): BacklogAdapter & { calls: EditCall[] } {
  const tasks = new Map<string, BacklogTaskDetail>();
  for (const t of seed) {
    tasks.set(t.id.toLowerCase(), t);
  }
  const poison = new Set((opts.poisonEdits ?? []).map((id) => id.toLowerCase()));
  const poisonViews = new Set((opts.poisonViews ?? []).map((id) => id.toLowerCase()));
  const bulkListDrops = new Set((opts.bulkListDrops ?? []).map((id) => id.toLowerCase()));
  const calls: EditCall[] = [];
  const conflictsServed = new Map<string, number>();
  const validationsServed = new Map<string, number>();
  const notImplemented = (name: string) => (): never => {
    throw new Error(`fakeAdapter: ${name} is not implemented`);
  };
  const probeOpt = opts.probe;
  return {
    // The fake stands in for the Backlog adapter, so it carries the Backlog adapter's own identity
    // rather than a literal — a fixture that invents its own provenance string is how a projection
    // test comes to assert a value no adapter produces.
    sourceAdapterVersion: BACKLOG_SOURCE_ADAPTER_VERSION,
    statusFlowHints: BACKLOG_STATUS_FLOW_HINTS,
    probe:
      probeOpt === undefined
        ? notImplemented("probe")
        : async (): Promise<BacklogCapability> => {
            if (probeOpt instanceof Error) {
              throw probeOpt;
            }
            return { version: "1.49.0", schemaVersion: 1 };
          },
    statusFlow: async () => [...DEFAULT_STATUS_FLOW],
    listTasks:
      opts.listTasks === undefined
        ? notImplemented("listTasks")
        : async (listOpts?: ListTasksOptions): Promise<BacklogTask[]> => {
            const mode = opts.listTasks;
            if (mode instanceof Error) {
              throw mode;
            }
            let out = [...tasks.values()].map(toSummary);
            if (listOpts?.status === undefined && bulkListDrops.size > 0) {
              out = out.filter((task) => !bulkListDrops.has(task.id.toLowerCase()));
            }
            if (listOpts?.status !== undefined) {
              const want = listOpts.status.toLowerCase();
              out = out.filter((task) => task.status.toLowerCase() === want);
            }
            if (listOpts?.labels !== undefined && listOpts.labels.length > 0) {
              const wanted = listOpts.labels.map((label) => label.toLowerCase());
              out = out.filter((task) => {
                const have = new Set(task.labels.map((label) => label.toLowerCase()));
                return wanted.every((label) => have.has(label));
              });
            }
            return out;
          },
    searchByLabel: notImplemented("searchByLabel"),
    searchTasks: notImplemented("searchTasks"),
    createTask: notImplemented("createTask"),
    // A Quest actor-context failure is global, so the real adapter's assertWriteReady throws it
    // before any write (LCLI-582). Only that kind of injected error is mirrored here; a per-task
    // failure is not something a pre-write check could know.
    ...(opts.editTaskThrows !== undefined && isQuestActorContextFailure(opts.editTaskThrows)
      ? {
          assertWriteReady: (): void => {
            throw opts.editTaskThrows;
          },
        }
      : {}),
    calls,
    async viewTask(id: string): Promise<BacklogTaskDetail | null> {
      if (poisonViews.has(id.toLowerCase())) {
        throw new Error(`simulated Backlog read failure viewing ${id}`);
      }
      return tasks.get(id.toLowerCase()) ?? null;
    },
    async editTask(id: string, patch: EditTaskPatch): Promise<void> {
      calls.push({ id, patch });
      if (opts.editTaskThrows !== undefined) {
        throw opts.editTaskThrows;
      }
      if (opts.editTaskConflictsFirst !== undefined) {
        const seen = conflictsServed.get(id.toLowerCase()) ?? 0;
        if (seen < opts.editTaskConflictsFirst) {
          conflictsServed.set(id.toLowerCase(), seen + 1);
          throw new LoreError("conflict", `task "${id}" changed since it was read`, "re-read the task and retry", {
            id,
          });
        }
      }
      const race = opts.editTaskValidation;
      if (race !== undefined) {
        const seen = validationsServed.get(id.toLowerCase()) ?? 0;
        if (seen < race.times) {
          validationsServed.set(id.toLowerCase(), seen + 1);
          const current = tasks.get(id.toLowerCase());
          if (race.competingWrite !== undefined && current !== undefined) {
            tasks.set(id.toLowerCase(), {
              ...race.competingWrite(current),
              revision: `${current.revision ?? "r"}+${seen + 1}`,
            });
          }
          throw race.error;
        }
      }
      if (poison.has(id.toLowerCase())) {
        throw new Error(`simulated Backlog failure editing ${id}`);
      }
      const existing = tasks.get(id.toLowerCase());
      if (existing === undefined) {
        throw new LoreError("not_found", `task "${id}" not found`, "");
      }
      const unmatched = (patch.removeLabels ?? []).filter((l) => !existing.labels.includes(l));
      if (opts.strictRemovals === true && unmatched.length > 0) {
        throw new LoreError(
          "validation",
          `${id} --remove-label: no entry matches ${JSON.stringify(unmatched[0])}`,
          "",
          {
            record: id,
            unmatched,
          },
        );
      }
      const labels = new Set(existing.labels.map((l) => l.toLowerCase()));
      const byLower = new Map(existing.labels.map((l) => [l.toLowerCase(), l]));
      for (const add of patch.addLabels ?? []) {
        if (!labels.has(add.toLowerCase())) {
          labels.add(add.toLowerCase());
          byLower.set(add.toLowerCase(), add);
        }
      }
      for (const remove of patch.removeLabels ?? []) {
        labels.delete(remove.toLowerCase());
        byLower.delete(remove.toLowerCase());
      }
      const nextLabels = [...labels].map((l) => byLower.get(l) as string);
      // Mirrors the real adapter's `--doc` accumulator (backlog.ts's `for (const doc of patch.doc ?? [])`):
      // it emits one repeated flag per entry, so an EMPTY array sends zero flags and is a no-op, exactly
      // like `undefined` — never a "clear". Both must leave `documentation` untouched.
      const nextDocs = patch.doc !== undefined && patch.doc.length > 0 ? [...patch.doc] : existing.documentation;
      tasks.set(id.toLowerCase(), { ...existing, labels: nextLabels, documentation: nextDocs });
    },
  };
}

/**
 * Removes a scratch folder, trying again while Windows still holds it for a moment after a program
 * in it has ended (LCLI-564; `rmSync`'s own retry options are not honored by Bun). Give the hook
 * that calls it a generous timeout.
 */
export async function removeScratch(root: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException).code);
      if (!["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(code) || attempt > 10) throw error;
      await Bun.sleep(250 * attempt);
    }
  }
}
