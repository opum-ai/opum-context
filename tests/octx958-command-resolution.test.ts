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

test("a probe that exits 127 is a missing command, so the alias is tried and used", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context" && e.argv[1] === "--version") return ok("", 127);
    if (e.argv[0] === "lore" && e.argv[1] === "--version") return ok("0.15.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-127", resume: { id: "octx958-127" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });

  const probes = seen.filter((argv) => argv[1] === "--version");
  expect(probes).toEqual([["opum-context", "--version"], ["lore", "--version"]]);
  const reads = seen.filter((argv) => argv[1] === "query" || argv[1] === "types");
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(reads.every((argv) => argv[0] === "lore")).toBe(true);
  await ui.unmount();
});

test("a hanging probe does not count as found: the next name is tried and used", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context" && e.argv[1] === "--version") {
      await gate;

      return ok("1.0.0");
    }
    if (e.argv[1] === "--version") return ok("0.15.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-hang", resume: { id: "octx958-hang" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });
  await clock.advance(31_000);
  release();
  await clock.settle();

  const probes = seen.filter((argv) => argv[1] === "--version");
  expect(probes).toEqual([["opum-context", "--version"], ["lore", "--version"]]);
  const reads = seen.filter((argv) => argv[1] === "query" || argv[1] === "types");
  expect(reads.length).toBeGreaterThanOrEqual(2);
  expect(reads.every((argv) => argv[0] === "lore")).toBe(true);

  // The alias hit is remembered; the timed-out probe is not retried on the next refresh.
  seen.length = 0;
  await ui.press({ key: "refresh" });
  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([]);
  expect(seen.some((argv) => argv[0] === "lore" && argv[1] === "query")).toBe(true);
  await ui.unmount();
});

test("a timed-out probe with no alias found is not remembered: the next refresh probes again", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  let hanging = true;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context" && e.argv[1] === "--version" && hanging) {
      await gate;

      return ok("1.0.0");
    }
    if (e.argv[0] === "lore") throw new Error("spawn lore ENOENT");
    if (e.argv[1] === "--version") return ok("1.0.0");

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-hang-miss", resume: { id: "octx958-hang-miss" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });
  await clock.advance(31_000);
  release();
  await clock.settle();

  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([
    ["opum-context", "--version"],
    ["lore", "--version"],
  ]);
  expect(
    await ui.find({
      type: "Text",
      text: /Opum Context is not installed: neither `opum-context` nor `lore` is on PATH\./,
    }),
  ).toBeDefined();

  // The timeout was not remembered as a hit: once opum-context answers, a new probe finds it.
  hanging = false;
  seen.length = 0;
  await ui.press({ key: "refresh" });
  expect(seen.filter((argv) => argv[1] === "--version")).toEqual([["opum-context", "--version"]]);
  expect(seen.some((argv) => argv[0] === "opum-context" && argv[1] === "query")).toBe(true);
  await ui.unmount();
});

test("a found command that disappears mid-session is looked up again once, and the run retried", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  const seen: string[][] = [];
  let gone = false;
  let shape: "throw" | "127" = "throw";
  on("process.run", async (_$, e) => {
    seen.push([...e.argv]);
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context" && gone) {
      if (shape === "throw") throw new Error("spawn opum-context ENOENT");

      return ok("", 127);
    }
    if (e.argv[1] === "--version") return ok("1.0.0");

    return answer(e.argv);
  });

  for (const one of ["throw", "127"] as const) {
    shape = one;
    gone = false;
    seen.length = 0;
    await $.session.end({
      reason: "clear",
      sessionId: `octx958-vanish-${one}`,
      resume: { id: `octx958-vanish-${one}` },
    });
    const ui = await $.ui.mount({
      plugin: "opum-context",
      surface: "terminal",
      component: "Pane",
      requestId: "context-pane",
      props: PANE,
    });
    await ui.press({ key: "refresh" });
    expect(seen.some((argv) => argv[0] === "opum-context" && argv[1] === "query")).toBe(true);

    seen.length = 0;
    gone = true;
    await ui.press({ key: "refresh" });
    expect(seen.filter((argv) => argv[1] === "--version")).toEqual([
      ["opum-context", "--version"],
      ["lore", "--version"],
    ]);
    const reads = seen.filter((argv) => argv[1] === "query" || argv[1] === "types");
    const loreReads = reads.filter((argv) => argv[0] === "lore");
    expect(loreReads.length).toBeGreaterThanOrEqual(2);
    expect(loreReads.some((argv) => argv[1] === "query")).toBe(true);
    expect(loreReads.some((argv) => argv[1] === "types")).toBe(true);

    // The replacement is remembered: the next refresh neither probes nor looks again.
    seen.length = 0;
    await ui.press({ key: "refresh" });
    expect(seen.filter((argv) => argv[1] === "--version")).toEqual([]);
    expect(seen.some((argv) => argv[0] === "lore" && argv[1] === "query")).toBe(true);
    await ui.unmount();
  }
});

test("the landing prompt and the New hint name the command that was found, under both names", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  on("tool.register", async (_$, e) => ({ value: { tool: `mcp__opum-context__${e.name}` } }));
  on("ui.open", async () => ({ value: { isPlaced: true } }));
  const fills: string[] = [];
  on("prompt.fill", async (_$, e) => {
    fills.push(typeof e.text === "string" ? e.text : "");

    return { isFilled: true };
  });
  let opumPresent = true;
  on("process.run", async (_$, e) => {
    if (e.argv[0] === "git") return ok(e.argv.includes("status") ? " M docs/adr/0001-x.md\n" : "/repo\n");
    if (e.argv[0] === "opum-context" && !opumPresent) throw new Error("spawn opum-context ENOENT");
    if (e.argv[1] === "--version") return ok("1.0.0");

    return answer(e.argv);
  });

  for (const named of ["opum-context", "lore"] as const) {
    opumPresent = named === "opum-context";
    await $.session.end({
      reason: "clear",
      sessionId: `octx958-text-${named}`,
      resume: { id: `octx958-text-${named}` },
    });
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    await clock.settle();
    const ui = await $.ui.mount({
      plugin: "opum-context",
      surface: "terminal",
      component: "Pane",
      requestId: "context-pane",
      props: PANE,
    });
    await ui.press({ key: "tab-browse" });
    await clock.settle();
    expect(await ui.find({ key: "land" })).toBeDefined();
    await ui.press({ key: "land" });
    await clock.settle();
    expect(fills.at(-1)).toContain(`Run \`${named} check\` as the definition of done.`);
    await ui.press({ key: "tab-new" });
    expect(
      await ui.find({ type: "Text", text: new RegExp(`Runs \`${named} new\` in this repository`) }),
    ).toBeDefined();
    await ui.unmount();
  }
});

test("when only lore is found, the timeout message names lore", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 9, 2, 12) });
  mock.env(on, {});
  mock.store(on);
  engine(on);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  on("process.run", async (_$, e) => {
    if (e.argv[0] === "git") return ok("/repo\n");
    if (e.argv[0] === "opum-context") throw new Error("spawn opum-context ENOENT");
    if (e.argv[1] === "--version") return ok("0.15.0");
    if (e.argv[1] === "query") {
      await gate;

      return ok("", 1);
    }

    return answer(e.argv);
  });

  await $.session.end({ reason: "clear", sessionId: "octx958-timeout", resume: { id: "octx958-timeout" } });
  const ui = await $.ui.mount({
    plugin: "opum-context",
    surface: "terminal",
    component: "Pane",
    requestId: "context-pane",
    props: PANE,
  });
  await ui.press({ key: "refresh" });
  await clock.advance(31_000);
  release();
  await clock.settle();

  expect(await ui.find({ type: "Text", text: /Browse: lore did not answer within 30 seconds/ })).toBeDefined();
  expect(await ui.find({ type: "Text", text: /opum-context did not answer/ })).toBeUndefined();
  await ui.unmount();
});
