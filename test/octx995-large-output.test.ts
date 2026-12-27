/**
 * octx995-large-output.test.ts — OCTX-995: more than 1 MB of JSON arrives COMPLETE through a pipe.
 *
 * The CLI serializes a `--json` envelope once and writes it as ONE `process.stdout.write`
 * (output.ts `emit`). On a real pipe that write blocks once the pipe buffer (~64 KB) is full and
 * completes only as the reader drains, so the reader is the load-bearing half of the pipe contract.
 * `cli-exit-flush.test.ts` pins the writer half (an early `process.exit()` truncating a piped
 * envelope at exactly 64 KB) but only on POSIX: its helper pipes through `sh -c "... | cat"` and is
 * win32-skipped for that reason. This suite pins the READER half — slow and fast — on every platform
 * CI runs: Linux and Windows in CI, macOS by hand.
 *
 * The reader has to be real. Bun's own spawned-pipe reader drains a child's stdout from the first
 * byte regardless of whether the test ever reads it (measured while writing this test: a child that
 * wrote 1.7 MB into a completely unread `stdout: "pipe"` exited 0 in well under a second — the same
 * fact `cli-exit-flush.test.ts` records as the reason it pipes through a downstream process). So a
 * genuinely slow reader must own the pipe's read end itself, and `node`'s child pipes are
 * demand-driven: beyond a small buffer, nothing moves until it is read. The test therefore drives the CLI
 * through a small `node -e` parent ({@link PIPE_PARENT}) that spawns the program exactly as the other
 * subprocess suites do (`[process.execPath, cli.ts, …]`, stdout as a pipe), holds the pipe unread for
 * {@link SLOW_START_PAUSE_MS}, asserts the child is STILL RUNNING then (a child that was not blocked
 * in its write is already gone — the parent exits 97 and marks stderr), then reads
 * {@link SLOW_PIECE_BYTES}-byte pieces with real {@link SLOW_READ_PAUSE_MS} pauses between them,
 * forwards every byte verbatim, and exits with the CLI's own exit code. No shell, no symlinks, no
 * platform branch: the same parent runs the fast reader (no hold, no pauses) and the error case.
 *
 * Shape. A made-up project in a temporary folder: {@link PAGE_COUNT} pages whose `title`/`summary`
 * are {@link TITLE_LEN} bytes each, so `graph --json` prints ~1.7 MB (≥ {@link MIN_JSON_BYTES},
 * asserted) — the size grows with the page count, one node per page. The files are written directly,
 * never through the program. The same command is run three ways:
 *
 * - **FILE**: stdout opened as a file (`Bun.file`), the bytes every piped capture must equal byte
 *   for byte.
 * - **SLOW READER**: the pipe held unread for 1 s, then drained piece by piece — exit 0, valid JSON,
 *   every page with the last one intact, byte for byte the file capture.
 * - **FAST READER**: the same pipe, drained from the first byte with no pauses.
 *
 * The error case runs `check --json` over {@link ERROR_PAGE_COUNT} pages that each carry one broken
 * link with a {@link ERROR_TARGET_LEN}-byte target (~600 KB report): it must also arrive complete
 * through the slow pipe, with exit 6 (`EXIT_CODES.validation`) and every finding intact.
 *
 * Finally, one test proves the shared byte-for-byte check is not vacuous: identical bytes pass, the
 * same bytes with the end cut off turn it red.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_CODES } from "../src/errors";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "cli.ts");

/** Real `node` runs the pipe reader ({@link PIPE_PARENT}); absent, the suite fails with that reason. */
const NODE = Bun.which("node");

/** The byte floor the task names (1 MB), with margin: the fixture prints ~1.7 MB. */
const MIN_JSON_BYTES = 1_500_000;
/** Pages in the success fixture; each is one graph node, so the export grows with the page count. */
const PAGE_COUNT = 260;
/** Title/summary length per page — two fields per node, ~1.7 MB of JSON across {@link PAGE_COUNT}. */
const TITLE_LEN = 6_500;
/** How long the slow reader reads NOTHING first — the child then sits blocked on a full pipe buffer. */
const SLOW_START_PAUSE_MS = 1_000;
/** A slow reader's piece size: at most this many bytes per read, well under the ~64 KB pipe buffer. */
const SLOW_PIECE_BYTES = 4_096;
/** A real pause between every later read — the slow reader stays slow while it drains. */
const SLOW_READ_PAUSE_MS = 20;
/** A fast reader's piece size: the whole pipe buffer, with no pauses. */
const FAST_PIECE_BYTES = 64 * 1024;
/** Pages in the error fixture, each carrying one broken link. */
const ERROR_PAGE_COUNT = 120;
/** Each broken link's target length — the finding message embeds it, ~600 KB of report in total. */
const ERROR_TARGET_LEN = 2_500;
/** The size of the made-up output of the red case. */
const RED_PAYLOAD = 300_000;
/** How many bytes the red case cuts off to prove the check turns red. */
const RED_CUT_BYTES = 4_096;

const LAST_ID = `spokes/spoke-${String(PAGE_COUNT - 1).padStart(3, "0")}`;
const LAST_ERROR_FILE = `spokes/spoke-${String(ERROR_PAGE_COUNT - 1).padStart(3, "0")}.md`;
const NOT_BLOCKED_MARKER = "OCTX995-NOT-BLOCKED";

/**
 * The `node -e` parent: spawn `<argv[1]> <argv[2] …args>` with stdout as a REAL pipe, hold it unread
 * for `initialMs` (argv[-3]) once the first output has arrived, then drain it in
 * `pieceBytes`-sized pieces (argv[-1]) with `pauseMs` between them (argv[-2]), forwarding every byte verbatim to its own stdout. It exits with the CLI's
 * exit code, or 97 with {@link NOT_BLOCKED_MARKER} on stderr when the child had already exited by the
 * time the reading began — the assertion that the pipe buffer really was full.
 */
const PIPE_PARENT = `
const cp = require("node:child_process");
const a = process.argv;
const initialMs = Number(a.at(-3));
const pauseMs = Number(a.at(-2));
const pieceBytes = Number(a.at(-1));
const cli = cp.spawn(a[1], [a[2], ...a.slice(3, -3)], { stdio: ["ignore", "pipe", "pipe"] });
let err = "";
cli.stderr.on("data", (c) => { err += c; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let held = initialMs === 0;
let pumping = false;
cli.stdout.on("readable", async () => {
  if (pumping) return;
  pumping = true;
  if (!held) {
    // Output has arrived. Nothing is read for a while; a child with more to write must still run.
    await sleep(initialMs);
    held = true;
    if (cli.exitCode !== null || cli.signalCode !== null) {
      process.stderr.write("${NOT_BLOCKED_MARKER} exitCode=" + cli.exitCode + " stderr=" + err.slice(0, 200) + "\\n");
      process.exit(97);
    }
  }
  let chunk;
  while ((chunk = cli.stdout.read(pieceBytes)) !== null) {
    process.stdout.write(chunk);
    if (pauseMs > 0) await sleep(pauseMs);
  }
  pumping = false;
});
cli.on("close", (code) => {
  process.exitCode = code ?? 98; // ended by a signal
  if (process.exitCode !== 0) process.stderr.write(err);
});
`;

/** Every temporary folder this suite creates; removed in {@link afterAll}. */
const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function titleFor(i: number): string {
  return String.fromCharCode(97 + (i % 26)).repeat(TITLE_LEN);
}

function writeSuccessProject(root: string): void {
  const spokes = join(root, "docs", "spokes");
  mkdirSync(spokes, { recursive: true });
  for (let i = 0; i < PAGE_COUNT; i++) {
    const n = String(i).padStart(3, "0");
    const title = titleFor(i);
    const summary = String.fromCharCode(97 + ((i + 13) % 26)).repeat(TITLE_LEN);
    writeFileSync(
      join(spokes, `spoke-${n}.md`),
      `---\ntype: Reference\ntitle: "${title}"\nsummary: "${summary}"\n---\n# Spoke ${n}\n\nBody of spoke ${n}.\n`,
    );
  }
}

/** The broken link target of error page `i` — long, so each finding's message is large. */
function errorTargetFor(i: number): string {
  return `${String.fromCharCode(97 + (i % 26)).repeat(ERROR_TARGET_LEN)}.md`;
}

function writeErrorProject(root: string): void {
  const spokes = join(root, "docs", "spokes");
  mkdirSync(spokes, { recursive: true });
  for (let i = 0; i < ERROR_PAGE_COUNT; i++) {
    const n = String(i).padStart(3, "0");
    writeFileSync(
      join(spokes, `spoke-${n}.md`),
      `---\ntype: Reference\ntitle: Spoke ${n}\nsummary: A ref.\n---\n# Spoke ${n}\n\nSee [doc](${errorTargetFor(i)}).\n`,
    );
  }
}

interface RunResult {
  readonly bytes: Buffer;
  readonly stderr: string;
  readonly code: number;
}

/** Run `argv` with stdout opened as the file at `out` — "the output goes to a file" baseline. */
async function runToFile(argv: readonly string[], cwd: string, out: string): Promise<RunResult> {
  const proc = Bun.spawn([...argv], { cwd, stdout: Bun.file(out), stderr: "pipe" });
  const stderrPromise = new Response(proc.stderr).text();
  const code = await proc.exited;
  return { bytes: readFileSync(out), stderr: await stderrPromise, code };
}

interface ReadTiming {
  /** Hold the first read for this long — the child's one large write then blocks on a full pipe buffer. */
  readonly initialPauseMs: number;
  /** A real sleep between every later piece; `0` drains as fast as the pipe delivers. */
  readonly pauseMs: number;
  /** At most this many bytes per read. */
  readonly pieceBytes: number;
}

/**
 * Run `argv` with stdout as a pipe under `timing`, through the {@link PIPE_PARENT} reader, and
 * collect the forwarded bytes. The exit code is the CLI's own; 97 means the child was NOT still
 * running when the reading began (see {@link PIPE_PARENT}).
 */
async function readPiped(argv: readonly string[], cwd: string, timing: ReadTiming): Promise<RunResult> {
  if (NODE === null) {
    throw new Error("node is required to run the pipe reader");
  }
  const parent = Bun.spawn(
    [
      NODE,
      "-e",
      PIPE_PARENT,
      ...argv,
      String(timing.initialPauseMs),
      String(timing.pauseMs),
      String(timing.pieceBytes),
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const bytesPromise = (async () => Buffer.from(await new Response(parent.stdout).arrayBuffer()))();
  const stderrPromise = new Response(parent.stderr).text();
  const [code, bytes, stderr] = await Promise.all([parent.exited, bytesPromise, stderrPromise]);
  return { code, bytes, stderr };
}

/** The shared completeness check: received pipe bytes against the file baseline. */
function completenessVerdict(received: Uint8Array, baseline: Uint8Array): { ok: boolean; reason: string } {
  if (received.length !== baseline.length) {
    return { ok: false, reason: `received ${received.length} bytes, baseline has ${baseline.length}` };
  }
  if (!Buffer.from(received).equals(Buffer.from(baseline))) {
    return { ok: false, reason: "equal length but different bytes" };
  }
  return { ok: true, reason: "" };
}

interface GraphEnvelope {
  readonly kind: string;
  readonly data: {
    readonly nodes: readonly { readonly id: string; readonly title?: string }[];
  };
}

/** Parse `bytes` as the whole graph export: the size floor, every page, the last page intact. */
function expectWholeGraph(bytes: Buffer): GraphEnvelope {
  expect(bytes.length).toBeGreaterThanOrEqual(MIN_JSON_BYTES);
  const parsed = JSON.parse(bytes.toString("utf8")) as GraphEnvelope;
  expect(parsed.kind).toBe("graph.export");
  expect(parsed.data.nodes).toHaveLength(PAGE_COUNT);
  for (const node of parsed.data.nodes) {
    expect(node.title?.length).toBe(TITLE_LEN);
  }
  const last = parsed.data.nodes.at(-1);
  expect(last?.id).toBe(LAST_ID);
  expect(last?.title).toHaveLength(TITLE_LEN);
  return parsed;
}

interface CheckFinding {
  readonly rule: string;
  readonly file: string;
  readonly message: string;
}

interface CheckEnvelope {
  readonly kind: string;
  readonly data: {
    readonly errorCount: number;
    readonly findings: readonly CheckFinding[];
  };
}

/** Parse `bytes` as the full check report: every broken link present, including the last page's. */
function expectBrokenReport(bytes: Buffer): CheckEnvelope {
  const parsed = JSON.parse(bytes.toString("utf8")) as CheckEnvelope;
  expect(parsed.kind).toBe("check.report");
  const broken = parsed.data.findings.filter((finding) => finding.rule === "broken-link");
  expect(broken).toHaveLength(ERROR_PAGE_COUNT);
  expect(parsed.data.errorCount).toBeGreaterThanOrEqual(ERROR_PAGE_COUNT);
  const lastTarget = errorTargetFor(ERROR_PAGE_COUNT - 1);
  const last = broken.find((finding) => finding.file === LAST_ERROR_FILE);
  expect(last, `no broken-link finding for ${LAST_ERROR_FILE}`).toBeDefined();
  expect(
    last?.message.includes(lastTarget),
    `message does not name the last target: ${last?.message.slice(0, 80)}`,
  ).toBe(true);
  return parsed;
}

describe("OCTX-995: more than 1 MB of JSON arrives complete through a pipe", () => {
  let root = "";
  let baseline: Buffer = Buffer.alloc(0);

  beforeAll(async () => {
    root = tempRoot("octx995-large-output-");
    writeSuccessProject(root);
    const toFile = await runToFile([process.execPath, CLI_ENTRY, "graph", "--json"], root, join(root, "graph.json"));
    expect(toFile.code, toFile.stderr).toBe(0);
    baseline = toFile.bytes;
    expectWholeGraph(baseline);
  });

  afterAll(() => {
    for (const created of roots.splice(0)) {
      rmSync(created, { recursive: true, force: true });
    }
  });

  test("slow reader: the whole graph export arrives through a pipe, byte for byte, exit 0", async () => {
    const piped = await readPiped([process.execPath, CLI_ENTRY, "graph", "--json"], root, {
      initialPauseMs: SLOW_START_PAUSE_MS,
      pauseMs: SLOW_READ_PAUSE_MS,
      pieceBytes: SLOW_PIECE_BYTES,
    });
    expect(piped.stderr, piped.stderr).not.toContain(NOT_BLOCKED_MARKER);
    expect(piped.code, piped.stderr).toBe(0);
    expectWholeGraph(piped.bytes);
    const verdict = completenessVerdict(piped.bytes, baseline);
    expect(verdict.ok, verdict.reason).toBe(true);
  }, 60_000);

  test("fast reader: the same bytes arrive through a pipe drained from the first byte", async () => {
    const piped = await readPiped([process.execPath, CLI_ENTRY, "graph", "--json"], root, {
      initialPauseMs: 0,
      pauseMs: 0,
      pieceBytes: FAST_PIECE_BYTES,
    });
    expect(piped.code, piped.stderr).toBe(0);
    expectWholeGraph(piped.bytes);
    const verdict = completenessVerdict(piped.bytes, baseline);
    expect(verdict.ok, verdict.reason).toBe(true);
  }, 60_000);

  test("check --json: a report of 120 broken links arrives complete through a slow pipe, exit 6", async () => {
    const errorRoot = tempRoot("octx995-check-error-");
    writeErrorProject(errorRoot);
    const toFile = await runToFile(
      [process.execPath, CLI_ENTRY, "check", "--json"],
      errorRoot,
      join(errorRoot, "check.json"),
    );
    expect(toFile.code, toFile.stderr).toBe(EXIT_CODES.validation);
    const baselineBytes = toFile.bytes;
    expectBrokenReport(baselineBytes);

    const piped = await readPiped([process.execPath, CLI_ENTRY, "check", "--json"], errorRoot, {
      initialPauseMs: SLOW_START_PAUSE_MS,
      pauseMs: SLOW_READ_PAUSE_MS,
      pieceBytes: SLOW_PIECE_BYTES,
    });
    expect(piped.stderr, piped.stderr).not.toContain(NOT_BLOCKED_MARKER);
    expect(piped.code, piped.stderr).toBe(EXIT_CODES.validation);
    expectBrokenReport(piped.bytes);
    const verdict = completenessVerdict(piped.bytes, baselineBytes);
    expect(verdict.ok, verdict.reason).toBe(true);
  }, 60_000);

  test("the byte-for-byte check itself turns red on a cut stream", () => {
    const whole = Buffer.from("z".repeat(RED_PAYLOAD));
    // Identical bytes pass the check...
    expect(completenessVerdict(whole, whole).ok).toBe(true);
    // ...and the same bytes cut short — the truncation the check exists to catch — turn it red.
    const cut = whole.subarray(0, whole.length - RED_CUT_BYTES);
    const verdict = completenessVerdict(cut, whole);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason.length).toBeGreaterThan(0);
  }, 60_000);
});
