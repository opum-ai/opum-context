import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The source of a small wrapper that runs `hostProgram` in its own directory. On the macOS
 * runners node loads libnode.*.dylib relative to the executable, so a copy placed in a fixture
 * folder cannot start; exec'ing the real absolute path keeps its libraries beside it.
 */
export function hostProgramWrapperSource(hostProgram: string): string {
  return `#!/bin/sh\nexec ${JSON.stringify(realpathSync(hostProgram))} "$@"\n`;
}

/** Write the wrapper for `hostProgram` at `dest` (mode 0755) and return the wrapper's source. */
export function writeHostProgramWrapper(hostProgram: string, dest: string): string {
  const source = hostProgramWrapperSource(hostProgram);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, source, { flag: "wx" });
  chmodSync(dest, 0o755);
  return source;
}

/** The sha256 of the wrapper written for `hostProgram`, which is what the tool-cache scan hashes. */
export function hostProgramWrapperSha256(hostProgram: string): string {
  return createHash("sha256").update(hostProgramWrapperSource(hostProgram)).digest("hex");
}
