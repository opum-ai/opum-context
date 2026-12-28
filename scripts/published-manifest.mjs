#!/usr/bin/env node
// scripts/published-manifest.mjs — take out of ./package.json what only the repository needs,
// right before `npm pack` of the root launcher (OCTX-1002). `patchedDependencies` is read by
// `bun install` here; a user's install only prints a warning about it, and @ladybugdb/core is
// compiled into the platform programs. The caller restores the file with `git checkout`.
import { readFileSync, writeFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
delete manifest.patchedDependencies;
writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
