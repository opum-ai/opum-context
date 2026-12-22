import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scriptPath = join(import.meta.dir, "..", "scripts", "openssl-missing-smoke.sh");
const smokeTest = process.platform === "win32" ? test.skip : test;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lore-octx956-smoke-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

interface Fixture {
  readonly fakeBin: string;
  readonly opt: string;
  readonly keg: string;
  readonly program: string;
}

function fixture(options: { installed: boolean; hiddenBehavior?: "warn" | "quiet" }): Fixture {
  const fakeBin = join(root, "bin");
  const opt = join(root, "keg");
  const program = join(root, "opum-context");
  if (options.installed) {
    mkdirSync(join(opt, "lib"), { recursive: true });
    writeFileSync(join(opt, "lib", "libssl.3.dylib"), "");
  }
  mkdirSync(fakeBin, { recursive: true });
  writeExecutable(
    join(fakeBin, "brew"),
    [
      "#!/usr/bin/env bash",
      'if [ "$1" = "--prefix" ] && [ "$2" = "openssl@3" ]; then',
      `  printf '%s\\n' '${opt}'`,
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  // Bare `mktemp -d` targets /var/folders, which a sandboxed run cannot write; macOS keeps it
  // here via a template under TMPDIR, which the real runner does not need but this test does.
  writeExecutable(
    join(fakeBin, "mktemp"),
    [
      "#!/usr/bin/env bash",
      'real=/usr/bin/mktemp; [ -x "$real" ] || real=/bin/mktemp',
      'exec "$real" -d "${TMPDIR:-/tmp}/octx956-smoke.XXXXXX"',
      "",
    ].join("\n"),
  );
  const hiddenMode = options.hiddenBehavior ?? "warn";
  writeExecutable(
    program,
    [
      "#!/usr/bin/env bash",
      `lib='${join(opt, "lib", "libssl.3.dylib")}'`,
      'if [ -f "$lib" ]; then',
      '  printf \'{"data":{"backend":"indexed"}}\\n\'',
      "  exit 0",
      "fi",
      'if [ -n "${OPUM_CONTEXT_INTERNAL_PACKAGE_QUALIFICATION:-}" ]; then',
      "  echo 'dlopen(/private/tmp/secret.node, 0x0001): Library not loaded: @rpath/libssl.3.dylib' >&2",
      '  echo "  Referenced from: <D857588D> /private/tmp/secret.node" >&2',
      "  exit 1",
      "fi",
      ...(hiddenMode === "warn"
        ? [
            "  echo 'warning: indexed retrieval needs OpenSSL 3 (libssl.3.dylib and libcrypto.3.dylib), which was not found; run `brew install openssl@3`; using the in-memory reference backend' >&2",
          ]
        : []),
      'printf \'{"data":{"backend":"reference"}}\\n\'',
      "exit 0",
      "",
    ].join("\n"),
  );
  return { fakeBin, opt, keg: options.installed ? realpathSync(opt) : opt, program };
}

function runSmoke(fixture: Fixture) {
  return Bun.spawnSync(["bash", scriptPath, fixture.program], {
    env: { ...process.env, PATH: `${fixture.fakeBin}:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
}

smokeTest("passes when the warning appears only while openssl@3 is hidden, and restores it", () => {
  const f = fixture({ installed: true, hiddenBehavior: "warn" });
  const result = runSmoke(f);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("indexed retrieval needs OpenSSL 3");
  expect(existsSync(join(f.keg, "lib", "libssl.3.dylib"))).toBe(true);
  expect(existsSync(`${f.keg}.octx956`)).toBe(false);
});

smokeTest("fails when openssl@3 was never installed", () => {
  const f = fixture({ installed: false });
  const result = runSmoke(f);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("openssl@3 is not installed: no positive control");
});

smokeTest("fails when the warning is absent while hidden", () => {
  const f = fixture({ installed: true, hiddenBehavior: "quiet" });
  const result = runSmoke(f);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("the warning does not name the fix");
});
