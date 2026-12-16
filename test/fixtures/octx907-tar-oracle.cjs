// OCTX-907: the node-tar oracle, executed by the REAL Node binary (review B1).
//
// Under `bun test`, importing `tar` runs node-tar inside Bun's runtime (Bun's Buffer and zlib),
// so a parity verdict made in-process would not come from Node at all. The test spawns this
// fixture with the probed `node`: `node octx907-tar-oracle.cjs <archive> <strict:0|1>`. It prints
// ONE JSON line:
//
//   { node, execPath, bun, tar, entries, warnings }
//
// `bun` is process.versions.bun (absent on real Node, so JSON.stringify omits the key and the
// caller sees undefined), `tar` is the loaded node-tar's package.json version, and a throw is
// reported as a warning so strict-mode rejections and parse failures share one shape.
const [, , file, strictArg] = process.argv;
if (!file || (strictArg !== "0" && strictArg !== "1")) {
  process.stderr.write("usage: octx907-tar-oracle.cjs <archive> <strict:0|1>\n");
  process.exit(2);
}
const strict = strictArg === "1";
const tar = require("tar");
const tarVersion = require("tar/package.json").version;

const entries = [];
const warnings = [];

async function main() {
  try {
    await tar.t({
      file,
      strict,
      onwarn: (code, message) => warnings.push(`${code}: ${message}`),
      onentry: (entry) => {
        if (typeof entry.path === "string" && entry.path !== "") {
          entries.push({ path: entry.path, size: entry.size ?? 0 });
        }
      },
    });
  } catch (error) {
    warnings.push(`THROW: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.stdout.write(
    `${JSON.stringify({
      node: process.version,
      execPath: process.execPath,
      bun: process.versions.bun,
      tar: tarVersion,
      entries,
      warnings,
    })}\n`,
  );
}

main();
