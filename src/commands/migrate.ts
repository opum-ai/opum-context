/**
 * commands/migrate.ts — `lore migrate [--dry-run]` (OCTX-834 / P6; DEC-317 Q3 and (a9)).
 *
 * The thin layer over `core/migrate.ts`: parse the one flag, run the migration, emit the report.
 * The contract's exit codes come from the error types the core raises — `conflict` (5) for a
 * refusal that wrote nothing, `drift` (6) when the workspace moved but could not be staged, when
 * git's index still lists the old paths, when git ignores the new folder, or when git could not be
 * asked.
 */

import { inStartedName } from "../core/command-name";
import {
  leftoverSkillLines,
  MigrationConflict,
  MigrationElsewhere,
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
  /** Test seam only: forwarded to the core so an injected short write can prove the restore path. */
  readonly writeFile?: (path: string, content: string) => Promise<void>;
}

/**
 * Run `lore migrate`: parse `[--dry-run]`, migrate, emit the report, and return the exit code —
 * `0`, or `5` for a dry run whose plan a real run would refuse.
 */
export async function runMigrate(options: MigrateCommandOptions): Promise<number> {
  const parsed = parseCommandArgs(options.args, "migrate");
  if (parsed.positionals.length > 0) {
    throw usage(
      `unexpected argument "${parsed.positionals[0]}"`,
      inStartedName("run `opum-context migrate [--dry-run]`"),
    );
  }
  let report: MigrationReport;
  try {
    report = await migrateDataDirectory(options.root, {
      dryRun: parsed.flags.has("dry-run"),
      ...(options.writeFile === undefined ? {} : { writeFile: options.writeFile }),
    });
  } catch (error) {
    if (error instanceof MigrationElsewhere) {
      // The command alone is renamed: the folder's path may itself contain the command's name.
      const command = inStartedName("`opum-context migrate`");
      throw new LoreError(
        "not_found",
        `${error.message}. Nothing was written.`,
        `run ${command} in ${error.workspace}`,
      );
    }
    // OCTX-991: the both-folders conflict carries the same hint, `input` and printed lists as the
    // refusal of any other write.
    if (error instanceof MigrationConflict) {
      const { hint, input, printed, removable } = error.refusal ?? {};
      const conflict = new LoreError("conflict", error.message, hint, input, undefined, printed);
      conflict.saidRemovable = removable === true;
      throw conflict;
    }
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
  // A dry run prints the full plan even when a real run would refuse (OCTX-834 F7), but its exit
  // code still says "would refuse": 5, the same code the real run's conflict carries.
  return report.dryRun && (report.dirty.length > 0 || report.ignored.length > 0) ? 5 : 0;
}

/**
 * The {@link LoreError} a filesystem errno maps to, or `null` only when the failure is not an
 * errno at all (a programming fault, which the universal exit-1 catch-all is for). `denied` covers
 * a read-only file, directory or filesystem; `conflict` covers a directory or file appearing where
 * the move needs the other, the Windows transient-lock codes a rename can hit, and — via the
 * fallback — a full disk (ENOSPC), quota (EDQUOT) or I/O fault (EIO), so the declared exit-code
 * set is exhaustive; `not_found` covers a path that vanished between the plan and the write.
 */
function filesystemError(error: unknown): LoreError | null {
  const message = error instanceof Error ? error.message : String(error);
  const code = errnoCode(error);
  // Not an errno at all: a programming fault, which the universal exit-1 catch-all is for.
  if (code === undefined) return null;
  switch (code) {
    case "EACCES":
    case "EPERM":
    case "EROFS":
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
      // ENOSPC, EDQUOT, EIO, EMFILE and any other errno a filesystem can raise. The manifest
      // declares this command's exit-code set, so nothing may escape as exit 1; a write that ran
      // out of space or hit an I/O fault is a `conflict` (5) — the run refused, and the restore
      // path has put the workspace back (OCTX-834 F3).
      return new LoreError(
        "conflict",
        `${message} (${code})`,
        inStartedName("Check free space and filesystem health, then re-run `opum-context migrate`."),
      );
  }
}

/**
 * The human report: what happened, the entries that would block a real run (a dry run still prints
 * the plan around them, OCTX-834 F7), then one line per leftover skill file migrate will not touch.
 */
function renderReport(report: MigrationReport): string {
  const lines = [report.message];
  for (const rewrite of report.rewrites) lines.push(`  ${rewrite.kind}: ${rewrite.path}`);
  for (const path of report.dirty) lines.push(`  dirty: ${path}`);
  for (const path of report.ignored) lines.push(`  ignored: ${path}`);
  lines.push(...leftoverSkillLines(report));
  return lines.join("\n");
}
