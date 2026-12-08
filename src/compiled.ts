#!/usr/bin/env bun
/** Compiled-distribution entrypoint; unlike an imported CLI module, this always runs Lore. */

// biome-ignore assist/source/organizeImports: lifeline must be the FIRST import, so it captures the launch parent before the rest of the graph loads (OCTX-799, DEC-282 (a20)).
import { armLifeline } from "./core/lifeline";
import { main } from "./cli";

armLifeline();
await main();
