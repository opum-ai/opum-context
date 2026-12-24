import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { packageBuildConfig } from "../benchmark/ladybug/package-build";

const ROOT = join(import.meta.dir, "..");
const RELEASE_PATH = join(ROOT, ".github", "workflows", "release.yml");
const COMPILE_COMMAND = /\bbun\s+build\b[^\n]*\s--compile\b[^\n]*\ssrc\/compiled\.ts\b/;

function releaseTargets(): string[] {
  const workflow = yaml.load(readFileSync(RELEASE_PATH, "utf8"), { schema: yaml.JSON_SCHEMA }) as {
    jobs?: { setup?: { steps?: Array<{ id?: string; run?: string }> } };
  };
  const script = workflow.jobs?.setup?.steps?.find((step) => step.id === "matrix")?.run ?? "";
  const match = /matrix='([^']+)'/.exec(script);
  if (match?.[1] === undefined) throw new Error("release setup job is missing its matrix literal");
  const matrix = JSON.parse(match[1]) as Array<{ target?: unknown }>;
  return matrix.map((entry) => String(entry.target ?? ""));
}

test("packageBuildConfig returns both autoload options as false for every platform target", () => {
  const targets = releaseTargets();
  expect(targets).toHaveLength(6);
  for (const target of targets) {
    const config = packageBuildConfig("src/compiled.ts", target, "dist/opum-context");
    expect(typeof config.compile).toBe("object");
    const compile = config.compile as { autoloadBunfig?: unknown; autoloadDotenv?: unknown };
    expect(`${target}:${String(compile.autoloadBunfig)}`).toBe(`${target}:false`);
    expect(`${target}:${String(compile.autoloadDotenv)}`).toBe(`${target}:false`);
  }
});

test("every tracked command line that compiles src/compiled.ts names both options", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && !path.startsWith(".quest/") && !path.startsWith("test/"));
  const matches: Array<{ path: string; line: string }> = [];
  for (const path of tracked) {
    const bytes = readFileSync(join(ROOT, path));
    if (bytes.includes(0)) continue;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (COMPILE_COMMAND.test(line)) matches.push({ path, line });
    }
  }
  const paths = matches.map((match) => match.path);
  for (const path of [".github/workflows/ci.yml", "docker/e2e/Dockerfile", "package.json"]) {
    expect(paths).toContain(path);
  }
  for (const match of matches) {
    expect(`${match.path}: ${match.line.includes("--no-compile-autoload-bunfig")}`).toBe(`${match.path}: true`);
    expect(`${match.path}: ${match.line.includes("--no-compile-autoload-dotenv")}`).toBe(`${match.path}: true`);
  }
});
