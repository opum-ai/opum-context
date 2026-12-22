/**
 * `lore export --schema-version <PROJECTION_SCHEMA_VERSION>` — deterministic JSONL OKF projection.
 *
 * The supported version is {@link PROJECTION_SCHEMA_VERSION} and is never spelled out here: this
 * comment, the manifest summary and the manifest example each carried a literal "1.0" that went
 * stale when the exporter moved to 1.1 (LCLI-512).
 */

import { join } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import { resolveHeadSha } from "../adapters/git";
import { listTasksWithSource } from "../adapters/tracker";
import { loadBundle, readRootIndexFrontmatter } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import { loadProfile } from "../core/profile";
import { buildProjection, PROJECTION_SCHEMA_VERSION } from "../core/projection";
import { DOCS_DIR } from "../core/scaffold";
import { addTaskReadWarning } from "../core/task-read";
import { EXIT_OK, LoreError, WarningCollector, type Writer } from "../errors";
import { VERSION } from "../meta";
import { emit, type OutputContext, type Renderable } from "../output";
import { parseCommandArgs, singleOptionValue } from "./args";

export interface ExportOptions {
  readonly root: string;
  readonly output: OutputContext;
  readonly args: readonly string[];
  readonly stdout?: Writer;
  readonly stderr?: Writer;
  readonly adapter?: BacklogAdapter;
  readonly resolveGitCommit?: (root: string) => string | null;
  readonly generatedAt?: string | null;
}

export async function runExport(options: ExportOptions): Promise<number> {
  const schemaVersion = parseExportArgs(options.args, options.output);
  // Everything below this line may touch bundle, Backlog, or Git state. Keeping
  // version parsing above it makes unsupported breaking versions fail first.
  const profile = loadProfile({ root: options.root });
  const warnings = new WarningCollector();
  const graph = loadBundle(join(options.root, DOCS_DIR), { warnings, frontmatterLint: false, profile });
  const listing = await listTasksWithSource(options.root, options.adapter);
  addTaskReadWarning(warnings, graph, listing.taskRead);
  warnings.flush({ color: options.output.color, stderr: options.stderr });
  const gitCommit = (options.resolveGitCommit ?? resolveHeadSha)(options.root);
  const projection = buildProjection({
    graph,
    tasks: listing.tasks,
    sourceAdapterVersion: listing.sourceAdapterVersion,
    docsRoot: DOCS_DIR,
    okfVersion: graph.state.okfVersion,
    exporterVersion: VERSION,
    gitCommit,
    generatedAt:
      options.generatedAt !== undefined ? options.generatedAt : sourceDateEpoch(process.env.SOURCE_DATE_EPOCH),
    profile,
    rootIndex: readRootIndexFrontmatter(options.root, graph.state.okfVersion),
  });
  if (options.output.mode === "json") {
    const data = { projectionSchemaVersion: schemaVersion, records: projection.records };
    const renderable: Renderable<typeof data> = {
      kind: "projection.export",
      data,
      pretty: () => projection.jsonl,
      plain: () => projection.jsonl,
    };
    emit(renderable, options.output, options.stdout);
  } else {
    (options.stdout ?? process.stdout).write(projection.jsonl);
  }
  return EXIT_OK;
}

function parseExportArgs(args: readonly string[], output: OutputContext): string {
  void output;
  const parsed = parseCommandArgs(args, "export");
  if (parsed.positionals.length > 0) {
    throw usage(
      `unexpected argument "${parsed.positionals[0]}"`,
      inStartedName("run `opum-context export --help` to list options"),
    );
  }
  const rawVersion = singleOptionValue(parsed, "schema-version");
  if (rawVersion === "") {
    throw usage("--schema-version needs a value", `pass --schema-version ${PROJECTION_SCHEMA_VERSION}`);
  }
  const version = rawVersion ?? PROJECTION_SCHEMA_VERSION;
  if (version !== PROJECTION_SCHEMA_VERSION) {
    throw usage(
      `unsupported projection schema version "${version}"`,
      `this lore supports ${PROJECTION_SCHEMA_VERSION}`,
    );
  }
  return version;
}

function sourceDateEpoch(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw usage("SOURCE_DATE_EPOCH must be a non-negative number", "unset it or provide Unix epoch seconds");
  }
  return new Date(seconds * 1000).toISOString();
}

function usage(message: string, hint: string): LoreError {
  return new LoreError("usage", message, hint);
}
