/** Thin CLI layer for singular task-scoped agent context profiles. */

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import { dataPath } from "../adapters/data-directory";
import {
  type AgentContextExport,
  compileAgentContext,
  missingAgentProfile,
  missingAgentProfileWarning,
  packPinsConstitution,
  queryHitsSectionOmittedWarning,
  renderAgentContextMarkdown,
} from "../core/agent-context";
import {
  AGENT_PROFILES_DIR,
  type AgentProfile,
  findAgentProfile,
  loadAgentProfiles,
  validateAgentProfileReferences,
} from "../core/agent-profile";
import {
  type AgentWorkflowProjection,
  compileAgentWorkflowProjection,
  parseWorkflowBinding,
  parseWorkflowRequest,
  WORKFLOW_CONTRACT,
  WORKFLOW_CONTRACT_SELECTOR,
  type WorkflowBinding,
  WorkflowBindingError,
  type WorkflowBindingFailureCode,
} from "../core/agent-workflow";
import {
  type CompileWorkspaceAgentContextOptions,
  compileWorkspaceAgentContext,
} from "../core/agent-workspace-context";
import { inStartedName } from "../core/command-name";
import { compareCodeUnits } from "../core/order";
import { loadReferenceRetrievalGraph, type RetrievalGraphLoader } from "../core/retrieval";
import { parseTaskContract } from "../core/task-contract";
import type { WorkspaceRetrievalSelection } from "../core/workspace-retrieval";
import { EXIT_OK, LoreError, WarningCollector, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { constitutionPathFor } from "./agent-governance";
import { assertFlagAtMostOnce, parseCommandArgs, singleOptionValue, usage, workspaceSelection } from "./args";
import { readSource } from "./discover";
import { assertNoSymlinkInPath, classifyExistingFile, ensureDir, writeFileAtomic } from "./fswrite";

export interface AgentCommandOptions {
  readonly root: string;
  readonly output: OutputContext;
  readonly args: readonly string[];
  readonly stdout?: Writer;
  readonly stderr?: Writer;
  readonly adapter?: BacklogAdapter;
  readonly retrieval?: RetrievalGraphLoader;
  readonly readTaskFile?: (path: string) => string;
  /** Test seam for `--workspace` compiles, mirroring `retrieval` above (LCLI-432). */
  readonly loadWorkspaceProjection?: CompileWorkspaceAgentContextOptions["loadProjection"];
}

export interface AgentProfilesResult {
  readonly profiles: readonly AgentProfileSummary[];
}

export interface AgentProfileSummary {
  readonly name: string;
  readonly kind: AgentProfile["kind"];
  readonly description: string;
  readonly maxTokens: number;
  readonly sourceCount: number;
  readonly delegateCount: number;
}

export interface AgentProfileResult extends AgentProfileSummary {
  readonly pinned: readonly string[];
  readonly sources: readonly string[];
  readonly delegates: readonly string[];
  readonly path: string;
}

type AgentAction =
  | { readonly kind: "list" }
  | { readonly kind: "show"; readonly name: string }
  | {
      readonly kind: "context";
      readonly name: string;
      readonly task?: string;
      readonly taskFile?: string;
      readonly request?: string;
      readonly requestFile?: string;
      readonly maxTokens?: number;
      /**
       * `--provider-input-tokens <n>` (LCLI-682 AC2): a provider input-token count a caller supplies
       * MANUALLY, recorded in the pack's `providerUsage` with source `manual`. opum-cli's model
       * gateway records a `provider-reported` figure instead (MDL-15). A manual figure is never
       * treated as provider-reported — the AC3 ceilings are checked against lore's own estimate.
       */
      readonly providerInputTokens?: number;
      readonly out?: string;
      readonly force: boolean;
      readonly contract?: string;
      /**
       * `--task-contract <file|->` (LCLI-681): a controller-composed `TaskContract/v1` document
       * whose `documentation` links seed the lean startup pack. Exclusive with `--contract` and
       * with `--task`/`--task-file`, since the contract supplies the task itself.
       */
      readonly taskContract?: string;
      /** `--workspace`/`--repository` (LCLI-432): compile across an explicit workspace manifest. */
      readonly workspace?: WorkspaceRetrievalSelection;
    }
  | {
      readonly kind: "project";
      readonly name: string;
      readonly request?: string;
      readonly requestFile?: string;
    };

export async function runAgent(options: AgentCommandOptions): Promise<number> {
  const action = parseAgentArgs(options.args);
  const snapshot = loadAgentProfiles(options.root);
  const agentProfilesDir = snapshot.agentProfilesDir ?? dataPath(options.root, AGENT_PROFILES_DIR);
  const advisories = new WarningCollector();
  const retrieval = await (options.retrieval ?? loadReferenceRetrievalGraph)({
    root: options.root,
    warnings: advisories,
    frontmatterLint: false,
    adapter: options.adapter,
  });
  try {
    validateAgentProfileReferences(snapshot, retrieval.graph);
    // The workflow binding seam owns its public failure channel: contract-mode
    // failures are deterministic (stderr carries exactly the stable marker), so
    // dispatcher-level advisory noise is suppressed there and ordinary
    // non-contract paths keep their warnings.
    const bindingSeam = action.kind === "context" && action.contract !== undefined;
    if (!bindingSeam) advisories.flush({ color: options.output.color, stderr: options.stderr });
    if (action.kind === "list") {
      const data: AgentProfilesResult = {
        profiles: [...snapshot.profiles.values()].sort((a, b) => compareCodeUnits(a.name, b.name)).map(summary),
      };
      emit(profilesRenderable(data), options.output, options.stdout);
      return EXIT_OK;
    }
    // Only `show` needs the profile eagerly; the context/project paths resolve
    // their own profiles so the binding seam can fail closed with its own
    // stable markers instead of the generic top-level error.
    if (action.kind === "show") {
      const profile = findAgentProfile(snapshot, action.name);
      const data: AgentProfileResult = {
        ...summary(profile),
        pinned: profile.pinned.map((reference) => reference.normalized),
        sources: profile.sources.map((reference) => reference.normalized),
        delegates: [...profile.delegates],
        path: profile.path,
      };
      emit(profileRenderable(data), options.output, options.stdout);
      return EXIT_OK;
    }

    if (action.kind === "project") return runAgentProject(action, options);
    if (action.contract !== undefined) {
      return runContextContract({ ...action, contract: action.contract }, options);
    }

    // LCLI-681: a task contract is a THIRD input. It supplies the task itself — its `purpose` is
    // the ranking signal `--task` text would otherwise be — and its `documentation` links seed the
    // pack. Parsed here, once, so a malformed contract fails before any compilation work.
    const taskContract =
      action.taskContract === undefined ? undefined : parseTaskContract(readTaskContract(action, options));
    const task = taskContract === undefined ? resolveTask(action, options) : taskContract.purpose;
    // The bundle's built-in Constitution is auto-pinned into every bare pack, first among pinned
    // sources (LCLI-609; opum-doc ADR "Add Constitution and Constants document types to lore", R8
    // as clarified by Amendment 4). Discovered exactly as `lore agents` discovers it, so a
    // profile-declared Constitution (R12) is none. A `--workspace` pack spans several bundles, each
    // possibly with its own Constitution, and is left as it was: which one governs is not decided.
    const constitutionPath = action.workspace === undefined ? constitutionPathFor(options.root) : undefined;
    // A missing profile degrades to the bundle-wide query section plus a warning instead of the
    // `not_found` exit 3 it used to be (LCLI-575; opum-doc ADR ODOC-265, decision 2). The
    // placeholder is injected into the snapshot so the bare and `--workspace` compilers take it
    // through the same path as a real profile. Contract mode is untouched: it returned above and
    // still fails closed with its own markers — OPUM_WORKFLOW_LORE_ABSENT for a binding that names
    // an unknown profile (a `not_found`), and OPUM_WORKFLOW_LORE_BINDING_ABSENT when no binding was
    // supplied at all (LCLI-679, LCLI-685).
    const profileMissing = !snapshot.profiles.has(action.name);
    const compileSnapshot = profileMissing
      ? {
          profiles: new Map([
            ...snapshot.profiles,
            [action.name, missingAgentProfile(action.name, undefined, constitutionPath !== undefined)],
          ]),
          ...(snapshot.agentProfilesDir === undefined ? {} : { agentProfilesDir: snapshot.agentProfilesDir }),
        }
      : snapshot;
    const profile = findAgentProfile(compileSnapshot, action.name);
    const degraded = new WarningCollector();
    let data =
      action.workspace === undefined
        ? compileAgentContext(
            compileSnapshot,
            retrieval.graph,
            profile.name,
            task,
            action.maxTokens,
            constitutionPath,
            taskContract,
            action.providerInputTokens,
          )
        : await compileWorkspaceAgentContext(
            options.root,
            compileSnapshot,
            profile.name,
            task,
            action.maxTokens,
            {
              manifestPath: action.workspace.manifestPath,
              memberIds: action.workspace.memberIds,
              warnings: degraded,
              ...(options.loadWorkspaceProjection === undefined
                ? {}
                : { loadProjection: options.loadWorkspaceProjection }),
            },
            // LCLI-682 fix: the flag is advertised command-wide, so the workspace arm must carry it.
            action.providerInputTokens,
          );
    const markdown = renderAgentContextMarkdown(data, agentProfilesDir);
    if (action.out !== undefined) {
      const target = confineOutFile(action.out, options.root);
      assertNoSymlinkInPath(options.root, target.relPath);
      const state = classifyExistingFile(target.absPath, markdown);
      if (state === "differs" && !action.force) {
        throw new LoreError(
          "conflict",
          `cannot overwrite differing context file ${target.relPath}`,
          "pass --force to replace it, choose another --out path, or remove the existing file",
          { path: target.relPath },
        );
      }
      const writeAction = state === "missing" ? "created" : state === "unchanged" ? "unchanged" : "updated";
      if (state !== "unchanged") {
        ensureDir(options.root, dirname(target.relPath));
        writeFileAtomic(target.absPath, markdown, target.relPath);
      }
      data = { ...data, write: { path: target.relPath, action: writeAction } };
    }
    // Emitted only once the pack compiled, so a later failure never leaves a stray warning.
    if (profileMissing) {
      degraded.add(
        missingAgentProfileWarning(
          action.name,
          packPinsConstitution(data),
          agentProfilesDir,
          inStartedName("opum-context agent list"),
        ),
        "agent-profile-missing",
      );
    }
    if (data.queryHitsSectionOmitted === true && data.queryHitsOmitted > 0) {
      // The one state where the pack itself cannot say it: no room even for the section's heading.
      degraded.add(queryHitsSectionOmittedWarning(data.queryHitsOmitted), "agent-query-hits-omitted");
    }
    degraded.flush({ color: options.output.color, stderr: options.stderr });
    emit(contextRenderable(data, agentProfilesDir), options.output, options.stdout);
    return EXIT_OK;
  } finally {
    await retrieval.dispose?.();
  }
}

/**
 * Public workflow binding seam: `lore agent context <profile> --contract
 * opum-agent-workflow/v1 --json` with no `--task`. The request binding is read
 * from stdin exactly as the Opum facade sends it; stdout carries machine JSON
 * only (a bare success record on success; byte-empty on failure), and the
 * stable marker is echoed on stderr with the newline convention only. Every
 * failure mode is deterministic and fail-closed: no invented fallback data,
 * no advisory noise, ever.
 */
async function runWorkflowBinding(action: ContractContextAction, options: AgentCommandOptions) {
  let binding: WorkflowBinding;
  try {
    const raw =
      action.requestFile === undefined && action.request === undefined
        ? readBindingFromStdin()
        : resolveBindingFile(action, options);
    if (raw.trim() === "") {
      throw new WorkflowBindingError("OPUM_WORKFLOW_LORE_BINDING_ABSENT", "binding is empty");
    }
    binding = parseWorkflowBinding(raw);
  } catch (error) {
    return emitBindingFailure(error, options);
  }
  try {
    if (action.task !== undefined && action.task !== binding.taskId) {
      throw new WorkflowBindingError("OPUM_WORKFLOW_LORE_MISMATCH", "--task does not match the binding taskId", {
        flag: action.task,
        binding: binding.taskId,
      });
    }
    if (binding.profileId !== action.name) {
      throw new WorkflowBindingError(
        "OPUM_WORKFLOW_LORE_MISMATCH",
        "binding profileId does not match the requested profile",
        { binding: binding.profileId, profile: action.name },
      );
    }
    const snapshot = loadAgentProfiles(options.root);
    const advisories = new WarningCollector();
    const retrieval = await (options.retrieval ?? loadReferenceRetrievalGraph)({
      root: options.root,
      warnings: advisories,
      frontmatterLint: false,
      adapter: options.adapter,
    });
    try {
      validateAgentProfileReferences(snapshot, retrieval.graph);
      // Contract-mode determinism: advisory noise is deliberately discarded so
      // the public failure channel carries exactly the stable marker. Ordinary
      // non-contract paths keep their warnings.
      const request = parseWorkflowRequest(JSON.stringify({ task: { id: binding.taskId, text: binding.taskId } }));
      const projection = compileAgentWorkflowProjection(snapshot, retrieval.graph, action.name, request, {
        root: options.root,
        maxTokens: action.maxTokens,
        constitutionPath: constitutionPathFor(options.root),
      });
      const current = projection.profileRevision.sha256.replace(/^sha256:/, "");
      if (binding.profileRevision !== undefined && binding.profileRevision !== current) {
        throw new WorkflowBindingError("OPUM_WORKFLOW_LORE_STALE", "binding pins a stale profile revision", {
          pinned: binding.profileRevision,
          current,
        });
      }
      const now = Date.now();
      const record = {
        contract: WORKFLOW_CONTRACT,
        selectedVersion: 1,
        requestId: binding.requestId,
        taskId: binding.taskId,
        profileId: binding.profileId,
        profileRevision: current,
        digestAlgorithm: "sha256",
        digest: projection.contextDigestSha256,
        contextId: projection.contextId,
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 300_000).toISOString(),
        sourceIds: projection.sources,
      };
      options.stdout?.write(`${JSON.stringify(record)}\n`);
      return EXIT_OK;
    } finally {
      await retrieval.dispose?.();
    }
  } catch (error) {
    return emitBindingFailure(error, options);
  }
}

/**
 * Read the binding envelope from stdin for the contract seam. An unreadable
 * stdin — a directory bound to fd 0 (EISDIR), or a descriptor closed after open
 * — supplied no binding from the adapter's side, so it is attributed to
 * BINDING_ABSENT rather than left to fall through `emitBindingFailure` as a
 * generic INCOMPATIBLE. Both the default path in `runWorkflowBinding` and the
 * stdin branch of `resolveBindingFile` route through here so the marker does
 * not depend on which flag path the caller took (LCLI-685).
 */
function readBindingFromStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch (cause) {
    throw new WorkflowBindingError("OPUM_WORKFLOW_LORE_BINDING_ABSENT", "cannot read the binding from stdin", {
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

/** Read the binding envelope from a repo-confined --request file ("-" means stdin). */
function resolveBindingFile(action: ContractContextAction, options: AgentCommandOptions): string {
  const path = action.requestFile ?? action.request;
  if (path === undefined || path === "-") {
    return readBindingFromStdin();
  }
  const target = confineRepoFile(path, options.root, "--request");
  assertNoSymlinkInPath(options.root, target.relPath);
  return readSource(target.absPath, target.relPath);
}

function emitBindingFailure(error: unknown, options: AgentCommandOptions): number {
  const marker: WorkflowBindingFailureCode =
    error instanceof WorkflowBindingError
      ? error.marker
      : error instanceof LoreError
        ? error.type === "not_found"
          ? "OPUM_WORKFLOW_LORE_ABSENT"
          : error.type === "conflict"
            ? "OPUM_WORKFLOW_LORE_MISMATCH"
            : "OPUM_WORKFLOW_LORE_INCOMPATIBLE"
        : "OPUM_WORKFLOW_LORE_INCOMPATIBLE";
  // Strict contract: on failure stdout stays BYTE-EMPTY (machine JSON only on
  // success) and the stable marker is echoed on stderr; exit is nonzero.
  options.stderr?.write(`${marker}\n`);
  return 1;
}
/**
 * `--contract` entry point: `lore agent context <profile> --contract
 * opum-agent-workflow/v1 --json`, with the request binding supplied on stdin
 * (or via `--request <repo-relative-path|->`). EVERY `--contract` invocation
 * goes through the binding seam; an optional `--task <taskId>` is only an exact
 * consistency check against the binding's `taskId`, never a standalone
 * request. The record shape and failure contract live on `runWorkflowBinding`.
 */
type ContractContextAction = AgentAction & { kind: "context"; contract: string };

async function runContextContract(action: ContractContextAction, options: AgentCommandOptions) {
  // The public binding seam owns EVERY --contract invocation — with or without
  // --task. The canonical Opum facade sends --task plus the exact stdin
  // binding; --task is an exact consistency check against the binding, and the
  // legacy envelope flow is not reachable in contract mode.
  return runWorkflowBinding(action, options);
}

/** Compile the read-only public opum-agent-workflow/v1 projection. */
async function runAgentProject(action: Extract<AgentAction, { kind: "project" }>, options: AgentCommandOptions) {
  const snapshot = loadAgentProfiles(options.root);
  const advisories = new WarningCollector();
  const retrieval = await (options.retrieval ?? loadReferenceRetrievalGraph)({
    root: options.root,
    warnings: advisories,
    frontmatterLint: false,
    adapter: options.adapter,
  });
  try {
    validateAgentProfileReferences(snapshot, retrieval.graph);
    advisories.flush({ color: options.output.color, stderr: options.stderr });
    findAgentProfile(snapshot, action.name);
    const request = parseWorkflowRequest(resolveRequest(action, options));
    const {
      selectedVersion: _sv,
      contextId: _cid,
      contextDigestSha256: _cds,
      ...facadeFields
    } = compileAgentWorkflowProjection(snapshot, retrieval.graph, action.name, request, {
      root: options.root,
      constitutionPath: constitutionPathFor(options.root),
    });
    // Byte-compatibility: the facade-only fields are stripped so existing
    // `agent project` consumers see exactly the pre-facade envelope.
    void _sv;
    void _cid;
    void _cds;
    emit(projectionRenderable(facadeFields as AgentWorkflowProjection), options.output, options.stdout);
    return EXIT_OK;
  } finally {
    await retrieval.dispose?.();
  }
}

function parseAgentArgs(args: readonly string[]): AgentAction {
  const parsed = parseCommandArgs(args, "agent");
  for (const flag of [
    "task",
    "task-file",
    "task-contract",
    "max-tokens",
    "provider-input-tokens",
    "out",
    "force",
    "request",
    "contract",
  ]) {
    assertFlagAtMostOnce(parsed, flag);
  }
  const action = parsed.positionals[0];
  if (action === undefined) {
    throw usage(
      inStartedName("`opum-context agent` needs an action"),
      inStartedName(
        "run `opum-context agent list`, `opum-context agent show <name>`, or `opum-context agent context <name> --task <text>`",
      ),
    );
  }
  if (action === "list") {
    assertArityAndNoFlags(
      parsed,
      1,
      inStartedName("`opum-context agent list` takes no arguments or command flags"),
      inStartedName("run `opum-context agent list`"),
    );
    return { kind: "list" };
  }
  if (action === "show") {
    assertArityAndNoFlags(
      parsed,
      2,
      inStartedName("`opum-context agent show` needs exactly one profile name"),
      inStartedName("run `opum-context agent show <name>`"),
    );
    return { kind: "show", name: parsed.positionals[1] as string };
  }
  if (action === "project") {
    if (parsed.positionals.length !== 2) {
      throw usage(
        inStartedName("`opum-context agent project` needs exactly one profile name"),
        inStartedName("run `opum-context agent project <name> --request <file>` (use --request - for stdin)"),
      );
    }
    for (const flag of [
      "task",
      "task-file",
      "task-contract",
      "max-tokens",
      "provider-input-tokens",
      "out",
      "force",
      "workspace",
      "repository",
    ]) {
      if (parsed.flags.has(flag)) {
        throw usage(
          inStartedName(`--${flag} is not a \`opum-context agent project\` flag`),
          inStartedName("`opum-context agent project` takes only --request"),
        );
      }
    }
    const request = nonEmptyOption(parsed, "request");
    return {
      kind: "project",
      name: parsed.positionals[1] as string,
      ...(request === undefined ? {} : { requestFile: request }),
    };
  }
  if (action !== "context") {
    throw usage(`unknown agent action "${action}"`, "use list, show, context, or project", { action });
  }
  if (parsed.positionals.length !== 2) {
    throw usage(
      inStartedName("`opum-context agent context` needs exactly one profile name"),
      inStartedName("run `opum-context agent context <name> --task <text>`"),
    );
  }
  const task = nonEmptyOption(parsed, "task");
  const taskFile = nonEmptyOption(parsed, "task-file");
  const taskContract = nonEmptyOption(parsed, "task-contract");
  const contract = nonEmptyOption(parsed, "contract");
  const request = nonEmptyOption(parsed, "request");
  const requestFile = nonEmptyOption(parsed, "request-file");
  const workspace = workspaceSelection(parsed);
  if (contract !== undefined && workspace !== undefined) {
    throw usage(
      "--workspace is not available with --contract",
      "compile without --contract, or drop --workspace/--repository",
    );
  }
  // Contract mode consumes the binding from stdin or --request; --task is an
  // optional exact consistency flag. --task-contract (LCLI-681) is a THIRD input: a
  // controller-composed TaskContract that supplies the task itself, so it is exclusive with the
  // binding seam, the request envelope, and the free-text task. Everything else still needs text.
  if (taskContract !== undefined) {
    if (contract !== undefined || request !== undefined || requestFile !== undefined) {
      throw usage(
        "--task-contract is not available with --contract/--request",
        "pass either the binding seam or a task contract, not both",
      );
    }
    if (task !== undefined || taskFile !== undefined) {
      throw usage("--task-contract supplies the task itself", "drop --task/--task-file, or drop --task-contract");
    }
    if (workspace !== undefined) {
      throw usage(
        "--task-contract is not available with --workspace",
        "compile the task contract against the local bundle, or drop --task-contract",
      );
    }
  } else if (contract === WORKFLOW_CONTRACT_SELECTOR) {
    if (taskFile !== undefined) {
      throw usage("--task-file is not available with --contract", "pass the binding on stdin or via --request");
    }
    if (request !== undefined && requestFile !== undefined) {
      throw usage("pass the binding via stdin or --request, not both", "omit --request to read stdin");
    }
  } else if ((task === undefined) === (taskFile === undefined)) {
    throw usage(
      "agent context needs exactly one of --task or --task-file",
      "pass task text directly or read it from one path (use --task-file - for stdin)",
    );
  }
  const rawMaxTokens = nonEmptyOption(parsed, "max-tokens");
  const maxTokens = rawMaxTokens === undefined ? undefined : parsePositiveInteger("--max-tokens", rawMaxTokens);
  const rawProviderInput = nonEmptyOption(parsed, "provider-input-tokens");
  const providerInputTokens =
    rawProviderInput === undefined ? undefined : parseNonNegativeInteger("--provider-input-tokens", rawProviderInput);
  // LCLI-682 fix: contract mode compiles no pack, so the flag has nowhere to land. It used to be
  // silently ignored there; reject the combination as a usage error instead.
  if (providerInputTokens !== undefined && contract !== undefined) {
    throw usage(
      "--provider-input-tokens is not available with --contract",
      "contract mode compiles no pack; drop --provider-input-tokens or compile without --contract",
    );
  }
  const out = nonEmptyOption(parsed, "out");
  const force = parsed.flags.has("force");
  if (force && out === undefined) {
    throw usage("--force requires --out", "pass an output path or remove --force");
  }
  if (contract !== undefined && contract !== WORKFLOW_CONTRACT_SELECTOR) {
    throw usage(`unsupported contract "${contract}"`, `this build serves ${WORKFLOW_CONTRACT_SELECTOR}`, { contract });
  }
  return {
    kind: "context",
    name: parsed.positionals[1] as string,
    ...(task === undefined ? {} : { task }),
    ...(taskFile === undefined ? {} : { taskFile }),
    ...(taskContract === undefined ? {} : { taskContract }),
    ...(request === undefined ? {} : { request }),
    ...(requestFile === undefined ? {} : { requestFile }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(providerInputTokens === undefined ? {} : { providerInputTokens }),
    ...(out === undefined ? {} : { out }),
    ...(workspace === undefined ? {} : { workspace }),
    force,
    ...(contract === undefined ? {} : { contract }),
  };
}

function assertArityAndNoFlags(
  parsed: ReturnType<typeof parseCommandArgs>,
  arity: number,
  message: string,
  hint: string,
): void {
  if (parsed.positionals.length !== arity || parsed.flags.size > 0) throw usage(message, hint);
}

function nonEmptyOption(parsed: ReturnType<typeof parseCommandArgs>, name: string): string | undefined {
  const value = singleOptionValue(parsed, name);
  if (value === undefined) return undefined;
  if (value.trim() === "") throw usage(`--${name} needs a value`, `pass --${name}=<value>`);
  return value;
}

function parsePositiveInteger(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) throw usage(`invalid ${flag} "${value}"`, `pass a positive integer, e.g. ${flag} 8000`);
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) throw usage(`${flag} "${value}" is too large`, "pass a smaller integer");
  if (parsed < 1) throw usage(`invalid ${flag} "${value}"`, `pass a positive integer, e.g. ${flag} 8000`);
  return parsed;
}

/** Like {@link parsePositiveInteger} but accepts `0`: a provider input-token count may legitimately be zero. */
function parseNonNegativeInteger(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw usage(`invalid ${flag} "${value}"`, `pass a non-negative integer, e.g. ${flag} 12000`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) throw usage(`${flag} "${value}" is too large`, "pass a smaller integer");
  return parsed;
}

/**
 * Read the `--task-contract` document (LCLI-681). `-` reads stdin, exactly like `--task-file`; a
 * path is repo-confined, exactly like `--request`, so a contract cannot escape the bundle root.
 */
function readTaskContract(action: Extract<AgentAction, { kind: "context" }>, options: AgentCommandOptions): string {
  const path = action.taskContract as string;
  if (path === "-") {
    try {
      return readFileSync(0, "utf8");
    } catch (cause) {
      throw new LoreError(
        "denied",
        "cannot read the task contract from stdin",
        "pipe a TaskContract/v1 JSON object to stdin",
        { path: "-", cause: cause instanceof Error ? cause.message : String(cause) },
      );
    }
  }
  const target = confineRepoFile(path, options.root, "--task-contract");
  assertNoSymlinkInPath(options.root, target.relPath);
  return readSource(target.absPath, target.relPath);
}

function resolveTask(action: Extract<AgentAction, { kind: "context" }>, options: AgentCommandOptions): string {
  if (action.task !== undefined) return action.task;
  const path = action.taskFile as string;
  if (options.readTaskFile !== undefined) return options.readTaskFile(path);
  if (path === "-") {
    try {
      return readFileSync(0, "utf8");
    } catch (cause) {
      throw new LoreError("denied", "cannot read task text from stdin", "pipe readable UTF-8 task text to stdin", {
        path: "-",
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
  const target = confineRepoFile(path, options.root, "--task-file");
  assertNoSymlinkInPath(options.root, target.relPath);
  return readSource(target.absPath, target.relPath);
}

/** Read the workflow request envelope: repo-relative file or stdin (default/-). */
function resolveRequest(action: Extract<AgentAction, { kind: "project" }>, options: AgentCommandOptions): string {
  const path = action.requestFile;
  if (path === undefined || path === "-") {
    try {
      return readFileSync(0, "utf8");
    } catch (cause) {
      throw new LoreError(
        "denied",
        "cannot read the request envelope from stdin",
        "pipe readable UTF-8 JSON to stdin or pass --request <file>",
        {
          path: "-",
          cause: cause instanceof Error ? cause.message : String(cause),
        },
      );
    }
  }
  const target = confineRepoFile(path, options.root, "--request");
  assertNoSymlinkInPath(options.root, target.relPath);
  return readSource(target.absPath, target.relPath);
}

function confineOutFile(out: string, root: string): { absPath: string; relPath: string } {
  return confineRepoFile(out, root, "--out");
}

function confineRepoFile(
  path: string,
  root: string,
  flag: "--out" | "--task-file" | "--task-contract" | "--request",
): { absPath: string; relPath: string } {
  const absPath = resolve(root, path);
  const rel = relative(root, absPath);
  if (isAbsolute(path) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw usage(`${flag} path "${path}" must name a file inside the repo`, `give ${flag} a repo-relative file path`);
  }
  return { absPath, relPath: rel.split(sep).join("/") };
}

function summary(profile: AgentProfile): AgentProfileSummary {
  return {
    name: profile.name,
    kind: profile.kind,
    description: profile.description,
    maxTokens: profile.maxTokens,
    sourceCount: profile.pinned.length + profile.sources.length,
    delegateCount: profile.delegates.length,
  };
}

function profilesRenderable(data: AgentProfilesResult): Renderable<AgentProfilesResult> {
  return {
    kind: "agent.profiles",
    data,
    pretty: renderProfiles,
    plain: renderProfiles,
  };
}

function profileRenderable(data: AgentProfileResult): Renderable<AgentProfileResult> {
  return {
    kind: "agent.profile",
    data,
    pretty: renderProfile,
    plain: renderProfile,
  };
}

function contextRenderable(data: AgentContextExport, agentProfilesDir?: string): Renderable<AgentContextExport> {
  return {
    kind: "agent.context.export",
    data,
    pretty: (value) => renderAgentContextMarkdown(value, agentProfilesDir),
    plain: (value) => renderAgentContextMarkdown(value, agentProfilesDir),
  };
}

function projectionRenderable(data: AgentWorkflowProjection): Renderable<AgentWorkflowProjection> {
  return {
    kind: "agent.workflow.projection",
    data,
    pretty: renderWorkflowProjection,
    plain: renderWorkflowProjection,
  };
}

function renderWorkflowProjection(data: AgentWorkflowProjection): string {
  const lines = [
    `${data.contract}/${data.version} — task ${data.request.task.id}`,
    `profile: ${data.context.profile.name}`,
    `contextDigest: ${data.contextDigest} (packDigest ${data.packDigest})`,
    `sources: ${data.sources.length === 0 ? "none" : data.sources.join(", ")}`,
    `profileRevision: ${data.profileRevision.path} ${data.profileRevision.sha256}`,
  ];
  if (data.inputRevisions.length === 0) {
    lines.push("inputRevisions: none");
  } else {
    lines.push("inputRevisions:");
    for (const revision of data.inputRevisions) {
      lines.push(`- ${revision.path} ${revision.sha256}`);
    }
  }
  lines.push(renderAgentContextMarkdown(data.context));
  return lines.join("\n");
}

function renderProfiles(data: AgentProfilesResult): string {
  if (data.profiles.length === 0) return "agent profiles: none";
  return [
    `agent profiles: ${data.profiles.length}`,
    ...data.profiles.map(
      (profile) =>
        `- ${profile.name} [${profile.kind}] — ${profile.description} (budget ${profile.maxTokens}; sources ${profile.sourceCount}; delegates ${profile.delegateCount})`,
    ),
  ].join("\n");
}

function renderProfile(data: AgentProfileResult): string {
  return [
    `${data.name} [${data.kind}] — ${data.description}`,
    `budget: ${data.maxTokens}`,
    `path: ${data.path}`,
    `pinned: ${data.pinned.length === 0 ? "none" : data.pinned.join(", ")}`,
    `sources: ${data.sources.length === 0 ? "none" : data.sources.join(", ")}`,
    `delegates: ${data.delegates.length === 0 ? "none" : data.delegates.join(", ")}`,
  ].join("\n");
}
