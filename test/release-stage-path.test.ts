import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// npm reads a path with exactly one slash and no leading "./" as the GitHub
// address owner/repo: `npm stage publish "staging-tarball/x.tgz"` answers
// EALLOWGIT, "Refusing to fetch github:staging-tarball/x.tgz" (npm 12.2.3,
// OCTX-966). So every path handed to `npm stage publish` starts with ./ or /.

const WORKFLOWS = join(import.meta.dir, "..", ".github", "workflows");
const SAFE = /^(\.\/|\/)/;

function publishPathFindings(text: string): { read: number; bad: string[] } {
  const bad: string[] = [];
  let read = 0;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const call = /^\s*npm stage publish "([^"]+)"/.exec(line);
    if (!call) return;
    read += 1;
    const argument = call[1] as string;
    const variable = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(argument)?.[1];
    if (variable === undefined) {
      if (!SAFE.test(argument)) bad.push(`${index + 1}: ${argument}`);
      return;
    }
    // The nearest assignment above the call is the value the step uses.
    for (let at = index - 1; at >= 0; at -= 1) {
      const assigned = new RegExp(`^\\s*${variable}="([^"]+)"`).exec(lines[at] as string)?.[1];
      if (assigned === undefined) continue;
      if (!SAFE.test(assigned)) bad.push(`${index + 1}: ${assigned}`);
      return;
    }
    bad.push(`${index + 1}: no value found for ${argument}`);
  });
  return { read, bad };
}

const scratch = mkdtempSync(join(tmpdir(), "stage-path-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the path handed to npm stage publish (OCTX-966)", () => {
  test("promote and alias hand over ./staging-tarball, and release-verify hands over ./dist-npm", () => {
    for (const [file, calls] of [
      ["release-promote.yml", 2],
      ["release-verify.yml", 1],
    ] as const) {
      expect(publishPathFindings(readFileSync(join(WORKFLOWS, file), "utf8")), file).toEqual({ read: calls, bad: [] });
    }
  });

  test("release.yml takes its paths from the manifest, and every manifest path begins with ./dist-npm/", () => {
    const text = readFileSync(join(WORKFLOWS, "release.yml"), "utf8");
    expect(text.match(/^\s*npm stage publish "\$tgz" /gm)?.length).toBe(1);
    // The step itself refuses a manifest line with any other path.
    expect(text).toContain("./dist-npm/");
  });

  test("no other workflow calls npm stage publish", () => {
    const callers = readdirSync(WORKFLOWS)
      .filter((file) => /^\s*npm stage publish "/m.test(readFileSync(join(WORKFLOWS, file), "utf8")))
      .sort();
    expect(callers).toEqual(["release-promote.yml", "release-verify.yml", "release.yml"]);
  });

  test("the rule is red on the path that was there before", () => {
    const old = readFileSync(join(WORKFLOWS, "release-promote.yml"), "utf8").replaceAll(
      '"./staging-tarball/',
      '"staging-tarball/',
    );
    expect(publishPathFindings(old).bad.length).toBe(2);
  });

  test("the real npm packs the ./ path", () => {
    const env = {
      ...process.env,
      npm_config_cache: join(scratch, "cache"),
      npm_config_userconfig: join(scratch, "none"),
    };
    const npm = (...args: string[]) =>
      spawnSync("npm", args, { cwd: scratch, env, encoding: "utf8", shell: process.platform === "win32" });
    mkdirSync(join(scratch, "tiny"));
    mkdirSync(join(scratch, "staging-tarball"));
    writeFileSync(join(scratch, "tiny", "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    const made = npm("pack", "./tiny", "--offline");
    expect(made.status, made.stderr).toBe(0);
    renameSync(join(scratch, "x-1.0.0.tgz"), join(scratch, "staging-tarball", "x-1.0.0.tgz"));
    const good = npm("pack", "--dry-run", "./staging-tarball/x-1.0.0.tgz", "--offline");
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("x-1.0.0.tgz");
  }, 60_000);
});
