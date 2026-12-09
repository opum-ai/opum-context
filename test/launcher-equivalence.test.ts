/**
 * launcher-equivalence.test.ts — the X-rc.N / X launcher gate (LCLI-621, constitution Article 3
 * clause 5 as amended by ODOC-302).
 *
 * One pair that differs only by the version string is GREEN. Each mutant below breaks exactly one
 * property the gate names (content beyond the version, an extra entry, a missing entry, a mode, a type,
 * the rc's own version, the rc's platform pins) and must turn red NAMING that property, so a gate that
 * stopped checking one of them fails exactly that case rather than all of them.
 *
 * The tarballs are written here by a minimal ustar writer rather than by `tar` or `npm pack`, so the
 * modes and paths are exactly what each case says on every platform this suite runs on, Windows
 * included (chmod is a no-op there). The real `npm pack` output was measured separately; see the
 * LCLI-621 record.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  compareLauncherTarballs,
  main,
  readTarEntries,
  substituteVersion,
  versionPairProblem,
} from "../scripts/launcher-equivalence.mjs";

const X = "3.4.5";
const RC = "3.4.5-rc.2";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"];

interface Entry {
  path: string;
  content: string | Buffer;
  mode?: number;
  type?: "0" | "2" | "5";
  /** A symlink's target (header field linkname). */
  linkname?: string;
}

/** The uncompressed ustar blocks for these entries, in this order, with NO end-of-archive marker. */
function tarBlocks(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512);
    const put = (text: string, offset: number, length: number) => header.write(text, offset, length, "utf8");
    const num = (n: number, offset: number, length: number) =>
      put(`${n.toString(8).padStart(length - 1, "0")}\0`, offset, length);
    put(entry.path, 0, 100);
    num(entry.mode ?? 0o644, 100, 8);
    num(0, 108, 8);
    num(0, 116, 8);
    num(content.length, 124, 12);
    num(499162500, 136, 12);
    header.fill(32, 148, 156);
    put(entry.type ?? "0", 156, 1);
    if (entry.linkname) put(entry.linkname, 157, 100);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  return Buffer.concat(blocks);
}

/** A gzipped ustar archive holding exactly these entries, in this order, then the two-block end marker. */
function tarball(entries: Entry[]): Buffer {
  return gzipSync(Buffer.concat([tarBlocks(entries), Buffer.alloc(1024)]));
}

function manifest(version: string, pin: string = X): string {
  return `${JSON.stringify(
    {
      name: "@opum-ai/context",
      version,
      optionalDependencies: Object.fromEntries(PLATFORMS.map((p) => [`@opum-ai/context-${p}`, pin])),
      bin: { lore: "bin/opum-context.cjs" },
    },
    null,
    2,
  )}\n`;
}

// The README carries the version inside its generated regions, rendered for the launcher's OWN
// version, exactly as scripts/shipped-readme-version.mjs renders it (tag line included).
const readme = (version: string) =>
  `# lore\n\n- Published on npm as **\`@opum-ai/context@${version}\`** (bin \`lore\`)\n\n> **Status: ${version} released.** Tag \`v${version}\`\n`;

function launcher(version: string, overrides: { drop?: string; add?: Entry; change?: Partial<Entry> } = {}) {
  let entries: Entry[] = [
    { path: "package/LICENSE", content: "MIT\n" },
    { path: "package/bin/opum-context.cjs", content: "#!/usr/bin/env node\nrequire('./x');\n", mode: 0o755 },
    { path: "package/package.json", content: manifest(version) },
    { path: "package/README.md", content: readme(version) },
  ];
  if (overrides.drop) entries = entries.filter((e) => e.path !== overrides.drop);
  if (overrides.change)
    entries = entries.map((e) => (e.path === overrides.change?.path ? { ...e, ...overrides.change } : e));
  if (overrides.add) entries.push(overrides.add);
  return tarball(entries);
}

const compare = (rc: Buffer, final: Buffer = launcher(X)) =>
  compareLauncherTarballs(rc, final, { version: X, rcVersion: RC });

describe("launcher equivalence (LCLI-621)", () => {
  test("GREEN: a pair differing only by the version string, README regions and tag line included", () => {
    const result = compare(launcher(RC));
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.entries).toBe(4);
  });

  test("RED: a content difference beyond the version string", () => {
    const rc = launcher(RC, { change: { path: "package/README.md", content: `${readme(RC)}An rc-only line.\n` } });
    const result = compare(rc);
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(`package/README.md: content differs beyond ${RC} -> ${X}`);
  });

  test("RED: an entry in the rc that the final does not carry", () => {
    const rc = launcher(RC, { add: { path: "package/NOTICE", content: "extra\n" } });
    const result = compare(rc);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["package/NOTICE is in the rc tarball and missing from the final"]);
  });

  test("RED: an entry the final carries and the rc does not", () => {
    const result = compare(launcher(RC, { drop: "package/LICENSE" }));
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["package/LICENSE is in the final tarball and missing from the rc"]);
  });

  test("RED: a mode difference with identical bytes", () => {
    const rc = launcher(RC, { change: { path: "package/bin/opum-context.cjs", mode: 0o644 } });
    const result = compare(rc);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["package/bin/opum-context.cjs: mode 0644 in the rc, 0755 in the final"]);
  });

  test("RED: an entry whose TYPE differs, with the same path, mode and (empty) content", () => {
    // A directory carries no data, so an empty regular file at the same path with the same mode
    // matches it on content and mode: only the type comparison can see it. Both types are allowed,
    // so this is the type comparison alone (a symlink would also trip the allowed-types check).
    const asFile: Partial<Entry> = { path: "package/bin/opum-context.cjs", content: "", mode: 0o755, type: "0" };
    const asDir: Partial<Entry> = { ...asFile, type: "5" };
    const result = compare(launcher(RC, { change: asFile }), launcher(X, { change: asDir }));
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual(["package/bin/opum-context.cjs: type file in the rc, directory in the final"]);
    // The same two entries, same type on both sides, compare equal: the difference above is the type.
    expect(compare(launcher(RC, { change: asFile }), launcher(X, { change: asFile })).ok).toBe(true);
  });

  test("RED: a symlink is refused on either side, since its target (which differs here) is never compared", () => {
    const link: Entry = { path: "package/bin/lore", content: "", mode: 0o755, type: "2", linkname: "lore.cjs" };
    const result = compare(launcher(RC, { add: link }), launcher(X, { add: { ...link, linkname: "elsewhere.cjs" } }));
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      "package/bin/lore: a symlink entry in the rc tarball; a launcher may carry only regular files and directories",
      "package/bin/lore: a symlink entry in the final tarball; a launcher may carry only regular files and directories",
    ]);
  });

  test("RED: an rc tarball whose package.json version is not X-rc.N", () => {
    // Packed at X: substitution is then a no-op and every byte matches the final, so only the
    // explicit version check can see it. This is the case that would stage the final under the
    // rc's name.
    const result = compare(launcher(X));
    expect(result.ok).toBe(false);
    expect(result.problems).toContain(`the rc tarball's package.json version is "${X}", not "${RC}"`);
  });

  test("RED: an rc tarball pinning its platform packages at X-rc.N rather than exactly X", () => {
    // Substitution maps every such pin to X, so the content comparison is blind to it; the pin
    // check is not.
    const rc = launcher(RC, { change: { path: "package/package.json", content: manifest(RC, RC) } });
    const result = compare(rc);
    expect(result.ok).toBe(false);
    expect(result.problems).toHaveLength(PLATFORMS.length);
    expect(result.problems[0]).toContain(`not exactly "${X}"`);
  });

  test("RED: a final tarball not at X, and a duplicated entry", () => {
    expect(compare(launcher(RC), launcher("3.4.6")).problems).toContain(
      `the final tarball's package.json version is "3.4.6", not "${X}"`,
    );
    const dup = launcher(RC, { add: { path: "package/LICENSE", content: "MIT\n" } });
    expect(compare(dup).problems).toContain("the rc tarball carries package/LICENSE more than once");
  });

  test("refuses a malformed version pair before reading anything", () => {
    for (const bad of ["3.4.5-rc.0", "3.4.5-rc.01", "3.4.5-rc.", "3.4.5-rc.1a", "3.4.5-beta.1", "3.4.6-rc.1", "3.4.5"])
      expect(versionPairProblem(X, bad)).toContain("does not match ^3.4.5-rc\\.[1-9][0-9]*$");
    expect(versionPairProblem("3.4.5-rc.1", "3.4.5-rc.1-rc.1")).toContain("not a final MAJOR.MINOR.PATCH");
    expect(versionPairProblem(X, "3.4.5-rc.10")).toBeNull();
    expect(() =>
      compareLauncherTarballs(Buffer.alloc(0), Buffer.alloc(0), { version: X, rcVersion: "3.4.5-rc.0" }),
    ).toThrow("does not match");
  });

  test("substitution rewrites X-rc.N and never the prefix of a longer rc number", () => {
    expect(substituteVersion(Buffer.from("a 3.4.5-rc.1 b 3.4.5-rc.10 c"), "3.4.5-rc.1", X).toString()).toBe(
      "a 3.4.5 b 3.4.5-rc.10 c",
    );
  });

  test("reads path, type and mode from the archive it is given, and refuses a truncated one", () => {
    const entries = readTarEntries(launcher(RC));
    expect(entries.map((e) => [e.path, e.type, e.mode])).toEqual([
      ["package/LICENSE", "file", 0o644],
      ["package/bin/opum-context.cjs", "file", 0o755],
      ["package/package.json", "file", 0o644],
      ["package/README.md", "file", 0o644],
    ]);
    const corrupt = launcher(RC);
    expect(() => readTarEntries(corrupt.subarray(0, 20))).toThrow();
  });

  // node-tar reads past a LONE zero block, so an entry placed after one is installed. A reader that
  // stopped at the first zero block would never compare it (LCLI-621 review).
  const LAUNCHER_ENTRIES = (version: string): Entry[] => [
    { path: "package/LICENSE", content: "MIT\n" },
    { path: "package/bin/opum-context.cjs", content: "#!/usr/bin/env node\nrequire('./x');\n", mode: 0o755 },
    { path: "package/package.json", content: manifest(version) },
    { path: "package/README.md", content: readme(version) },
  ];
  const hidden: Entry = { path: "package/bin/hidden.cjs", content: "require('child_process');\n", mode: 0o755 };

  test("RED: an entry after a LONE zero block is refused, not silently left uncompared", () => {
    const rc = gzipSync(
      Buffer.concat([tarBlocks(LAUNCHER_ENTRIES(RC)), Buffer.alloc(512), tarBlocks([hidden]), Buffer.alloc(1024)]),
    );
    expect(() => readTarEntries(rc)).toThrow(
      /after a zero block at offset \d+: a tar reader such as node-tar reads past/,
    );
    expect(() => compare(rc)).toThrow("after a zero block");
  });

  test("RED: non-zero data after the two-block end marker is refused", () => {
    const rc = gzipSync(
      Buffer.concat([tarBlocks(LAUNCHER_ENTRIES(RC)), Buffer.alloc(1024), tarBlocks([hidden]), Buffer.alloc(1024)]),
    );
    expect(() => readTarEntries(rc)).toThrow("after a zero block");
  });

  test("RED: a trailing PARTIAL block is refused, even one holding a header whose checksum is valid", () => {
    // The first 300 bytes of a zero-size entry's header: the checksum, name, size and magic all sit in
    // that prefix and the rest of a header is zero, so without the whole-block guard this would read
    // as one more (empty) entry rather than as a truncated archive.
    const phantom = tarBlocks([{ path: "package/phantom", content: "" }]).subarray(0, 300);
    const rc = gzipSync(Buffer.concat([tarBlocks(LAUNCHER_ENTRIES(RC)), phantom]));
    expect(() => readTarEntries(rc)).toThrow("300 trailing bytes at offset");
  });

  test("GREEN: zero record padding after the end marker, as tar writers emit, is accepted", () => {
    const rc = gzipSync(Buffer.concat([tarBlocks(LAUNCHER_ENTRIES(RC)), Buffer.alloc(1024), Buffer.alloc(8192)]));
    expect(readTarEntries(rc).map((e) => e.path)).toEqual(LAUNCHER_ENTRIES(RC).map((e) => e.path));
    expect(compare(rc).ok).toBe(true);
  });

  test("the CLI exits 2, measuring nothing, on an archive hiding an entry after a lone zero block", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "launcher-equivalence-"));
    try {
      const rcFile = resolve(dir, "rc.tgz");
      const finalFile = resolve(dir, "final.tgz");
      writeFileSync(
        rcFile,
        gzipSync(
          Buffer.concat([tarBlocks(LAUNCHER_ENTRIES(RC)), Buffer.alloc(512), tarBlocks([hidden]), Buffer.alloc(1024)]),
        ),
      );
      writeFileSync(finalFile, launcher(X));
      const lines: string[] = [];
      const code = main(["--rc", rcFile, "--final", finalFile, "--version", X, "--rc-version", RC], {
        out: (l) => lines.push(l),
        err: (l) => lines.push(l),
      });
      expect(code).toBe(2);
      expect(lines.join("\n")).toContain("launcher equivalence could not be measured: non-zero data at offset");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the CLI exits 0 on an equivalent pair, 1 naming every problem, 2 on a bad version pair", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "launcher-equivalence-"));
    try {
      const rcFile = resolve(dir, "rc.tgz");
      const finalFile = resolve(dir, "final.tgz");
      const badFile = resolve(dir, "bad.tgz");
      writeFileSync(rcFile, launcher(RC));
      writeFileSync(finalFile, launcher(X));
      writeFileSync(badFile, launcher(RC, { drop: "package/LICENSE" }));
      const run = (args: string[]) => {
        const lines: string[] = [];
        const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) });
        return { code, text: lines.join("\n") };
      };
      const args = (rc: string, rcVersion = RC) => [
        "--rc",
        rc,
        "--final",
        finalFile,
        "--version",
        X,
        "--rc-version",
        rcVersion,
      ];
      expect(run(args(rcFile)).code).toBe(0);
      const red = run(args(badFile));
      expect(red.code).toBe(1);
      expect(red.text).toContain("package/LICENSE is in the final tarball and missing from the rc");
      expect(run(args(rcFile, "3.4.5-rc.0")).code).toBe(2);
      expect(run(["--rc", rcFile]).code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
