/** `check --external` asks servers for no compressed answers: the source and the compiled program. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { runCheck } from "../src/commands/check";
import { EXIT_OK } from "../src/errors";
import { capture, removeScratch } from "./helpers";

const repo = join(import.meta.dir, "..");
const answers = [
  { label: "br", encoding: "br", body: brotliCompressSync("a body nobody reads") },
  { label: "gzip", encoding: "gzip", body: gzipSync("a body nobody reads") },
  { label: "a br label on other bytes", encoding: "br", body: Buffer.from("these bytes are not br") },
];
const routes = [
  { route: "a 200", paths: ["/page"] },
  { route: "a redirect", paths: ["/from", "/page"] },
];
const cases = answers.flatMap((answer) => routes.map((route) => ({ ...answer, ...route })));

type Case = (typeof cases)[number];
type Seen = { path: string; acceptEncoding: string | null };

/** Serves one case and records what each request asked for. It also stands in as an HTTP proxy. */
function serve(current: Case, seen: Seen[], hostname = "127.0.0.1", port = 0) {
  return Bun.serve({
    hostname,
    port,
    fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ path, acceptEncoding: request.headers.get("accept-encoding") });
      const redirect = path === "/from";
      return new Response(current.body, {
        status: redirect ? 302 : 200,
        headers: { "content-encoding": current.encoding, ...(redirect ? { location: "/page" } : {}) },
      });
    },
  });
}

/**
 * Serves on both loopback addresses, so that "localhost" is answered at once whichever a system
 * tries first. A system without ::1 has the IPv4 server only.
 */
function serveLocalhost(current: Case, seen: Seen[]) {
  const servers = [serve(current, seen)];
  const port = servers[0]?.port as number;
  try {
    servers.push(serve(current, seen, "::1", port));
  } catch {
    // No ::1 to listen on.
  }
  return {
    port,
    stop: () => {
      for (const server of servers) server.stop(true);
    },
  };
}

function bundle(root: string, url: string): void {
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  writeFileSync(join(root, "docs", "adr", "x.md"), `---\ntype: Reference\ntitle: X\n---\n\nSee [the page](${url}).\n`);
}

const asked = (current: Case): Seen[] => current.paths.map((path) => ({ path, acceptEncoding: null }));

/** The environment without any proxy setting, so that the surroundings decide nothing. */
const withoutProxy = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "external-encoding-"));
});
afterEach(() => removeScratch(root), 60_000);

describe("check --external asks servers for no compressed answers (source)", () => {
  test.each(cases)("$label on $route", async (current) => {
    const seen: Seen[] = [];
    const server = serveLocalhost(current, seen);
    // A pass-through, not a stub: the real fetch gets the program's own arguments.
    const originalFetch = globalThis.fetch;
    // No proxy of the surroundings may stand between the program and this server.
    const noProxy = ["NO_PROXY", "no_proxy"].map((name) => [name, process.env[name]] as const);
    for (const [name] of noProxy) process.env[name] = "localhost";
    const received: Buffer[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      received.push(Buffer.from(await response.clone().arrayBuffer()));
      return response;
    }) as unknown as typeof fetch;
    const stdout = capture();
    try {
      // A host name, so the address guard asks the injected resolver while the fetch reaches this server.
      bundle(root, `http://localhost:${server.port}${current.paths[0]}`);
      const code = await runCheck({
        root,
        output: { mode: "plain", color: false },
        args: ["--external"],
        stdout,
        stderr: capture(),
        resolveHost: async () => ["93.184.216.34"],
      });
      expect(code).toBe(EXIT_OK);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [name, value] of noProxy) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      server.stop();
    }
    expect(seen).toEqual(asked(current));
    expect(received).toEqual(current.paths.map(() => current.body));
    expect(stdout.text()).not.toContain("[external-link]");
  });
});

// The compiled program takes no injected resolver. Its address guard accepts a public literal
// address, and the program sends that request to the proxy HTTP_PROXY names: this server.
describe("check --external asks servers for no compressed answers (compiled program)", () => {
  let out: string;
  let program: string;

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), "external-encoding-bin-"));
    program = join(out, process.platform === "win32" ? "program.exe" : "program");
    // Built by the script and configuration the release builds its programs with, for this machine's
    // own Bun, so that nothing is downloaded. (The release builds x64 with the -baseline variant.)
    const system = process.platform === "win32" ? "windows" : process.platform;
    const built = Bun.spawnSync(
      [
        process.execPath,
        "benchmark/ladybug/package-build.ts",
        `--target=bun-${system}-${process.arch}`,
        `--outfile=${program}`,
        "--entrypoint=src/compiled.ts",
      ],
      { cwd: repo },
    );
    expect(built.exitCode, built.stderr.toString()).toBe(0);
  }, 120_000);

  afterAll(() => removeScratch(out), 60_000);

  test.each(cases)("$label on $route", async (current) => {
    const seen: Seen[] = [];
    const proxy = serve(current, seen);
    try {
      bundle(root, `http://93.184.216.34${current.paths[0]}`);
      const address = `http://127.0.0.1:${proxy.port}`;
      const child = Bun.spawn([program, "check", "--external", "--plain"], {
        cwd: root,
        env: { ...withoutProxy(), HTTP_PROXY: address, http_proxy: address },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(child.stdout).text();
      expect(await child.exited).toBe(EXIT_OK);
      expect(seen).toEqual(asked(current));
      expect(stdout).not.toContain("[external-link]");
    } finally {
      proxy.stop(true);
    }
  }, 30_000);
});
