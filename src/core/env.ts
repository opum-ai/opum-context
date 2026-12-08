/**
 * DEC-317 Q5 (OCTX-828): after the Lore -> Opum Context rebrand every environment variable the
 * module reads has an `OPUM_CONTEXT_*` primary. The pre-rebrand `LORE_*` name is still honoured
 * until at least 2027-04-01 (the alias window); when both are set the primary wins, and a run
 * that reads only the legacy name behaves identically but prints one deprecation line.
 *
 * The notice goes to stderr, never stdout: stdout carries the contract envelope (`--json`
 * included), so it must stay byte-identical whether the caller used the primary or the legacy
 * name. This file is the one place either name is read; a call site names only the primary.
 */

export const MODULE_ENV_PREFIX = "OPUM_CONTEXT_";
export const LEGACY_ENV_PREFIX = "LORE_";

type EnvMap = Readonly<Record<string, string | undefined>>;

/** One notice per distinct legacy variable per process (DEC-317 Q5). */
const announced = new Set<string>();

/** The legacy twin of a primary name: `OPUM_CONTEXT_X` -> `LORE_X`. */
export function legacyEnvName(primaryName: string): string {
  if (!primaryName.startsWith(MODULE_ENV_PREFIX)) {
    throw new Error(`${primaryName} is not an ${MODULE_ENV_PREFIX}* name`);
  }
  return `${LEGACY_ENV_PREFIX}${primaryName.slice(MODULE_ENV_PREFIX.length)}`;
}

/**
 * The value of `primaryName` (an `OPUM_CONTEXT_*` name) when set in `env`, else of its `LORE_*`
 * twin. A legacy-only read announces itself once on stderr; a primary read, or one where neither
 * is set, prints nothing. `env` is injectable so callers keep their test seams.
 */
export function readModuleEnv(primaryName: string, env: EnvMap = process.env): string | undefined {
  const primary = env[primaryName];
  if (primary !== undefined) return primary;
  const legacyName = legacyEnvName(primaryName);
  const legacy = env[legacyName];
  if (legacy === undefined) return undefined;
  announceDeprecation(legacyName, primaryName);
  return legacy;
}

function announceDeprecation(legacyName: string, primaryName: string): void {
  if (announced.has(legacyName)) return;
  announced.add(legacyName);
  process.stderr.write(
    `Warning: ${legacyName} is deprecated; use ${primaryName} instead (${legacyName} is honoured until at least 2027-04-01).\n`,
  );
}

/**
 * Test seam: forget which legacy names have been announced so a test can observe the notice for
 * more than one variable in one process. Production callers never need it.
 * @internal
 */
export function resetModuleEnvNoticesForTest(): void {
  announced.clear();
}
