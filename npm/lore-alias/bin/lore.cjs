#!/usr/bin/env node
"use strict";

// OCTX-835 / DEC-317 (a2) Q8 and (a6) Q2: the `lore` alias for @opum-ai/context.
//
// This launcher builds no binary and implements no behaviour. It prepends the
// legacy marker as the first argument and hands over to the module's own
// wrapper, so signal forwarding, process-group handling and platform resolution
// stay in one place, and the wrapper's lifeline (OTSK-571's counterpart here)
// reaches the alias for free. The wrapper then runs the platform binary, which
// consumes the marker. Under the marker the legacy `context` and `tasks` verbs
// are enabled; without it, the module refuses them as unknown commands.
//
// The marker is a plain argument, never an environment variable, so no
// OPUM_CONTEXT_* or LORE_* setting can switch the legacy verbs on. A person can
// still type it by hand: "only the alias sets it" means no ambient path does.
//
// MUST equal LEGACY_ALIAS_MARKER in src/core/legacy-alias.ts, which this file
// cannot import. test/octx835-lore-alias.test.ts asserts the two match.
// Removed with the alias at the end of the alias window.
const LEGACY_ALIAS_MARKER = "--opum-context-legacy-alias=lore";

// Wrapped in a function only so `return` is legal where this file is typechecked
// (tsconfig.scripts.json includes it): a CommonJS top-level `return` runs fine and is rejected by
// tsc, and a launcher shipped to users should be under the same static analysis as bin/.
// Behaviour is identical -- one frame, then the same in-process hand-over.
function main() {
  let wrapper;
  try {
    wrapper = require.resolve("@opum-ai/context/bin/opum-context.cjs");
  } catch {
    console.error("The lore alias could not find its module @opum-ai/context. Reinstall @opum-ai/lore.");
    process.exitCode = 1;
    return;
  }

  process.argv.splice(2, 0, LEGACY_ALIAS_MARKER);
  require(wrapper);
}

main();
