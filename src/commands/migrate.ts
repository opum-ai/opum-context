/**
 * commands/migrate.ts — `lore migrate [--dry-run]` (OCTX-834 / P6; DEC-317 Q3 and (a9)).
 *
 * The thin layer over `core/migrate.ts`: parse the one flag, run the migration, emit the report.
 * The contract's exit codes come from the error types the core raises — `conflict` (5) for a
 * refusal that wrote nothing, `drift` (6) when the workspace moved but could not be staged.
 */

import {
  leftoverSkillLines,
  MigrationConflict,
  type MigrationReport,
  MigrationStagingFailure,
  migrateDataDirectory,
} from "../core/migrate";
import { errnoCode, LoreError, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { parseCommandArgs, usage } from "./args";

export interface MigrateCommandOptions {
  /** The workspace root migrate operates on. */
  readonly root: string;
  /** The resolved output mode/color (from `output.ts`). */
  readonly output: OutputContext;
  /** The command's normalized positional tokens from Commander. */
  readonly args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  readonly stdout?: Writer;
}

/** Run `lore migrate`: parse `[--dry-run]`, migrate, emit the report, and return `0`. */
export async function runMigrate(options: MigrateCommandOptions): Promise<number> {
  const parsed = parseCommandArgs(options.args, "migrate");
  if (parsed.positionals.length > 0) {
    throw usage(`unexpected argument "${parsed.positionals[0]}"`, "run `lore migrate [--dry-run]`");
  }
  let report: MigrationReport;
  try {
    report = await migrateDataDirectory(options.root, { dryRun: parsed.flags.has("dry-run") });
  } catch (error) {
    if (error instanceof MigrationConflict) throw new LoreError("conflict", error.message);
    if (error instanceof MigrationStagingFailure) throw new LoreError("drift", error.message);
    // A raw filesystem failure would otherwise escape as exit 1 (uncaught) and make the command's
    // declared exit-code set a lie — the under/over-reporting the manifest's golden test exists to
    // catch. The mapping is the one commands/fswrite.ts uses for the same errno family.
    const mapped = filesystemError(error);
    if (mapped !== null) throw mapped;
    throw error;
  }
  const renderable: Renderable<MigrationReport> = {
    kind: "context.migrated",
    data: report,
    pretty: () => renderReport(report),
    plain: () => renderReport(report),
  };
  emit(renderable, options.output, options.stdout);
  return 0;
}

/**
 * The {@link LoreError} a filesystem errno maps to, or `null` when the failure is not one of the
 * contract's categories. `denied` covers a read-only file or directory; `conflict` covers a
 * directory or file appearing where the move needs the other, and the Windows transient-lock codes
 * a rename can hit; `not_found` covers a path that vanished between the plan and the write.
 */
function filesystemError(error: unknown): LoreError | null {
  const message = error instanceof Error ? error.message : String(error);
  switch (errnoCode(error)) {
    case "EACCES":
    case "EPERM":
      return new LoreError("denied", message);
    case "EEXIST":
    case "ENOTEMPTY":
    case "ENOTDIR":
    case "EISDIR":
    case "EBUSY":
      return new LoreError("conflict", message);
    case "ENOENT":
      return new LoreError("not_found", message);
    default:
      return null;
  }
}

/** The human report: what happened, then one line per leftover skill file migrate will not touch. */
function renderReport(report: MigrationReport): string {
  const lines = [report.message];
  for (const rewrite of report.rewrites) lines.push(`  ${rewrite.kind}: ${rewrite.path}`);
  lines.push(...leftoverSkillLines(report));
  return lines.join("\n");
}
