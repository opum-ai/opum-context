/**
 * core/legacy-alias.ts — the legacy-alias marker for the `@opum-ai/lore` package
 * (OCTX-835, P7; DEC-317 (a4) and (a6) Q2, as (a10) refined it).
 *
 * `lore context <id>` and `lore tasks <id>` survive P2's rename to `pack` and
 * `rollup` (OCTX-827) for the alias window, and only behind the alias. The alias
 * launcher (`npm/lore-alias/bin/lore.cjs`) prepends this token as the FIRST
 * argument; {@link run} consumes and strips it before anything reads argv, so no
 * later stage of the router can see it.
 *
 * (a4)'s conditions, which (a6) Q2 applies to this alias unchanged:
 *
 * 1. No ambient path sets the marker — not the environment, not config, not the
 *    tracker. The alias launcher's reserved argv token is the only supported
 *    route: `test/octx835-lore-alias.test.ts` sets every `OPUM_CONTEXT_*` and
 *    `LORE_*` variable without the token and gets the unknown-command refusal,
 *    then passes the token and gets the legacy verb.
 * 2. The token is accepted only as the FIRST argv token; anywhere else it is an
 *    ordinary unknown argument.
 * 3. It appears in neither the help nor the manifest unless the marker is set.
 * 4. It is removed with the alias at the end of the alias window.
 *
 * A person CAN type the token by hand. That is deliberate and matches the
 * precedent (opum-tasks' `--opum-tasks-legacy-alias=quest`, `src/application/
 * legacy-alias.ts` there): the marker gates a compatibility verb, not a security
 * boundary, so a hand-typed token only reproduces what the alias already offers.
 *
 * NOT CHOSEN (a6) Q2 / (a4): gating on `basename(process.argv0)`. `argv[0]` is
 * whatever the shell or a process manager chose to call the binary, so it is an
 * ambient path in exactly the sense condition 1 forbids.
 *
 * The launcher is plain CommonJS and cannot import this file, so it repeats the
 * marker string; `test/octx835-lore-alias.test.ts` asserts the two are equal.
 */

/**
 * The module the alias resolves — read only to name it on the legacy
 * `--version` line (DEC-317 (a10), P7 design point 1). The module's own
 * `opum-context --version` is unchanged and stays bare.
 */
export const MODULE_PACKAGE_NAME = "@opum-ai/context";

/**
 * (a10) P7 design point 2: the exact mirror of quest's marker spelling
 * (`--opum-tasks-legacy-alias=quest`), so the two aliases behave alike.
 *
 * MUST equal `LEGACY_ALIAS_MARKER` in `npm/lore-alias/bin/lore.cjs`, which cannot
 * import this file.
 */
export const LEGACY_ALIAS_MARKER = "--opum-context-legacy-alias=lore";

/**
 * The verbs that exist only under the marker ((a6) Q1, condition 3). They are
 * absent from the module's help and manifest, exactly as `browser` is in
 * opum-tasks; `src/core/manifest.ts` derives their manifest entries from the
 * module verbs they dispatch to, so the two can never disagree about flags or
 * exit codes.
 */
export const LEGACY_ONLY_COMMANDS: readonly string[] = ["context", "tasks"];

/** The module verb each legacy verb dispatches to (DEC-317 Q10's rename, OCTX-827). */
export const LEGACY_VERB_TARGETS: Readonly<Record<string, string>> = {
  context: "pack",
  tasks: "rollup",
};

/**
 * Split the marker off `input`. Returns whether it was the first token, plus the
 * argv with it stripped; nothing else in the router ever sees the token.
 */
export function consumeLegacyMarker(input: readonly string[]): {
  readonly legacy: boolean;
  readonly argv: readonly string[];
} {
  return input[0] === LEGACY_ALIAS_MARKER ? { legacy: true, argv: input.slice(1) } : { legacy: false, argv: input };
}
