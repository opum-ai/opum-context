import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

/**
 * OCTX-958: the pane finds the CLI under its new name first, then the legacy alias,
 * remembers only a hit for the session, and says what to install when neither exists.
 */

const PANE = {
  title: "Context",
  isFocused: true,
  bodyColumns: 80,
  placement: "dock" as const,
  scroll: { offset: 0, bodyRows: 80 },
  view: {},
};

const ok = (stdout: string, exitCode = 0) => ({
  value: { exitCode, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
});

const QUERY = JSON.stringify({ kind: "query.results", data: { hits: [] } });
const TYPES = JSON.stringify({ kind: "types.report", data: { types: [] } });

function answer(argv: readonly string[]) {
  const sub = argv[1] ?? "";
  if (sub === "query") return ok(QUERY);
  if (sub === "types") return ok(TYPES);

  return ok(JSON.stringify({ kind: "ok", data: {} }));
}

function engine(on: On): void {
  on("session.start", async (_$, e) => ({ cwd: e.cwd }));
  on("session.end", async (_$, e) => ({ sessionId: e.sessionId }));
}

test("the pane probes opum-context first, remembers a hit once per session, and probes again after session.end", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[1] === "--version") return ok("1.0.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-a", resume: { id: "octx958-a" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });
  await ui.press({ key: "refresh" });

  const probes = seen.filter((argv) => argv[1] === "--version");
  expect(probes).toEqual([["opum-context", "--version"]]);
  const reads = seen.filter((argv) => argv[1] === "query" || argv[1] === "types");
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(reads.every((argv) => argv[0] === "opum-context")).toBe(true);
  expect(seen.some((argv) => argv[0] === "lore")).toBe(false);

  await $.session.end({ reason: "clear", sessionId: "octx958-a", resume: { id: "octx958-a" } });
  await ui.press({ key: "refresh" });
  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([
    ["opum-context", "--version"],
    ["opum-context", "--version"],
  ]);
  await ui.unmount();
});

test("when opum-context cannot start the pane falls back to lore, after trying opum-context first", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context") throw new Error("spawn opum-context ENOENT");

    return e.argv[1] === "--version" ? ok("0.15.0") : answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-b", resume: { id: "octx958-b" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });

  const opProbe = seen.findIndex((argv) => argv[0] === "opum-context" && argv[1] === "--version");
  const loreProbe = seen.findIndex((argv) => argv[0] === "lore" && argv[1] === "--version");
  expect(opProbe).toBeGreaterThanOrEqual(0);
  expect(loreProbe).toBeGreaterThan(opProbe);
  const reads = seen.filter((argv) => argv[1] === "query" || argv[1] === "types");
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(reads.every((argv) => argv[0] === "lore")).toBe(true);
  await ui.unmount();
});

test("a present command that exits non-zero on its probe never falls through to lore", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context" && e.argv[1] === "--version") return ok("", 1);
    if (e.argv[0] === "lore" && e.argv[1] === "--version") return ok("0.15.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-c", resume: { id: "octx958-c" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });

  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([["opum-context", "--version"]]);
  expect(seen.some((argv) => argv[0] === "lore")).toBe(false);
  expect(seen.some((argv) => argv[0] === "opum-context" && argv[1] === "query")).toBe(true);
  await ui.unmount();
});

test("when neither command exists the pane says what to install, and a miss is not remembered", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  let installed = false;
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (!installed && (e.argv[0] === "opum-context" || e.argv[0] === "lore")) {
      throw new Error(`spawn ${e.argv[0]} ENOENT`);
    }
    if (e.argv[1] === "--version") return ok("1.0.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-d", resume: { id: "octx958-d" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });

  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([
    ["opum-context", "--version"],
    ["lore", "--version"],
  ]);
  expect(
    await ui.find({
      type: "Text",
      text: /Opum Context is not installed: neither `opum-context` nor `lore` is on PATH\. Install it with `npm i -g @opum-ai\/context`, then open this pane again\./,
    }),
  ).toBeDefined();

  installed = true;
  await ui.press({ key: "refresh" });
  expect(seen.filter((argv) => argv[1] === "--version").length).toBe(3);
  expect(seen.filter((argv) => argv[1] === "--version")[2]).toEqual(["opum-context", "--version"]);
  expect(seen.some((argv) => argv[0] === "opum-context" && argv[1] === "query")).toBe(true);
  await ui.unmount();
});
