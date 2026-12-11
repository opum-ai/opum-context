/**
 * OCTX-839 / DEC-305 (a3)(iii) and pair-lock ADR clause 3: Context finds its tracker as
 * `opum-tasks` first and `quest` second, by PRESENCE on PATH. Presence decides once — a
 * present-but-failing `opum-tasks` is never retried as `quest`. With neither present the module
 * refuses with one documented discriminator (`TRACKER_UNAVAILABLE_CODE`) whose `probed` field
 * carries the order, and it writes nothing.
 *
 * These are the assertions opum-e2e R12/R13 can point at; the R rows drive the real binaries by
 * marker, while these pin the resolution order on every platform (the `which` seam exists because
 * a Windows `.cmd` stub cannot shadow a real `.exe`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QuestSpawnResult } from "../src/adapters/quest";
import {
  createQuestAdapter,
  resolveTrackerBinary,
  TRACKER_BINARY_NAMES,
  TRACKER_UNAVAILABLE_CODE,
} from "../src/adapters/quest";
import { detectTrackerEnvironment, trackerEntry } from "../src/adapters/tracker-environment";
import { LoreError } from "../src/errors";

/** A `which` over a fixed set of present names. */
function whichFrom(present: readonly string[]): (name: string) => string | null {
  return (name) => (present.includes(name) ? `/stub/bin/${name}` : null);
}

const ENOENT = Object.assign(new Error("spawn opum-tasks ENOENT"), { code: "ENOENT" });

/** A spawn that records every argv and fails the way a missing binary does. */
function recordingMissingSpawn(calls: string[][]) {
  return async (args: readonly string[]): Promise<QuestSpawnResult> => {
    calls.push([...args]);
    throw ENOENT;
  };
}

describe("OCTX-839: the tracker probe order", () => {
  test("the order is opum-tasks then quest, and the legacy alias is last", () => {
    expect([...TRACKER_BINARY_NAMES]).toEqual(["opum-tasks", "quest"]);
  });

  // The contract opum-e2e reads is the DOCUMENTED string, not whatever the exported constant
  // happens to hold. Pinning the literal here is what stops a rename of the constant from being a
  // silent change to the contract (asserting the constant against itself would certify anything).
  test("the refusal discriminator is the documented literal", () => {
    expect(TRACKER_UNAVAILABLE_CODE).toBe("tracker.unavailable");
  });

  test("the first present name wins; quest is reached only when opum-tasks is absent", () => {
    expect(resolveTrackerBinary(whichFrom(["opum-tasks", "quest"]))).toBe("opum-tasks");
    expect(resolveTrackerBinary(whichFrom(["quest"]))).toBe("quest");
    expect(resolveTrackerBinary(whichFrom([]))).toBeUndefined();
  });

  test("a PATH lookup that throws reads as absent, and the next name is still tried", () => {
    const which = (name: string): string | null => {
      if (name === "opum-tasks") throw new Error("broken PATH");
      return "/stub/bin/quest";
    };
    expect(resolveTrackerBinary(which)).toBe("quest");
  });

  test("a present opum-tasks is the name the adapter attempts, and quest is never tried as a fallback", async () => {
    const calls: string[][] = [];
    const tracker = createQuestAdapter("/repo", {
      which: whichFrom(["opum-tasks", "quest"]),
      spawn: recordingMissingSpawn(calls),
      workspaceInitialized: () => true,
    });
    const error = await tracker.probe().catch((cause: unknown) => cause);
    // The refusal names the binary that was attempted. If the adapter had retried quest after the
    // ENOENT there would be a second call; presence-not-error means there is exactly one.
    expect(error).toBeInstanceOf(LoreError);
    expect((error as LoreError).input).toMatchObject({ binary: "opum-tasks" });
    expect(calls).toEqual([["--version"]]);
  });

  test("with neither name present the refusal is the documented discriminator, and a write writes nothing", async () => {
    const calls: string[][] = [];
    const tracker = createQuestAdapter("/repo", {
      which: whichFrom([]),
      spawn: recordingMissingSpawn(calls),
      workspaceInitialized: () => true,
      // A write resolves its actor BEFORE it touches the transport; supplying one here keeps this
      // test on the tracker-unavailable path rather than the actor-declaration refusal.
      actor: { id: "octx839-test", kind: "human" },
    });
    const error = await tracker.createTask({ title: "x" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(LoreError);
    const refusal = error as LoreError;
    expect(refusal.type).toBe("not_found");
    expect(refusal.input).toMatchObject({
      code: "tracker.unavailable",
      // F1: the absent case names the MODULE, not the alias, because that is what the remedy
      // installs. (opum-e2e pins code and probed, not this value or the message text.)
      binary: "opum-tasks",
      probed: ["opum-tasks", "quest"],
    });
    // The red that pins the absent-case remedy (F1): ADR 4's core-then-add, with the module as the
    // pinned fallback. Rewording the remedy without updating this test, or the reverse, fails here.
    expect(refusal.hint).toContain("npm i -g @opum-ai/core");
    expect(refusal.hint).toContain("opum add tasks");
    expect(refusal.hint).toContain("npm i -g @opum-ai/tasks@");
    // Only the probe ran: no task command reached the transport, so nothing was written.
    expect(calls).toEqual([["--version"]]);
  });
});

describe("OCTX-839: detectTrackerEnvironment reports the same order", () => {
  test("opum-tasks present: installed, and the module is the reported name", () => {
    const entry = trackerEntry(detectTrackerEnvironment("/repo", whichFrom(["opum-tasks"])), "quest");
    expect(entry).toMatchObject({ installed: true, binary: "opum-tasks", binaries: ["opum-tasks", "quest"] });
  });

  test("quest only: installed, and the alias is the reported name", () => {
    const entry = trackerEntry(detectTrackerEnvironment("/repo", whichFrom(["quest"])), "quest");
    expect(entry).toMatchObject({ installed: true, binary: "quest", binaries: ["opum-tasks", "quest"] });
  });

  test("neither present: not installed, and the reported name is the module the remedy installs", () => {
    const entry = trackerEntry(detectTrackerEnvironment("/repo", whichFrom([])), "quest");
    expect(entry).toMatchObject({ installed: false, binary: "opum-tasks", binaries: ["opum-tasks", "quest"] });
  });

  test("the other backends keep a single name", () => {
    const environment = detectTrackerEnvironment("/repo", whichFrom(["backlog", "jira"]));
    expect(trackerEntry(environment, "backlog")).toMatchObject({
      installed: true,
      binary: "backlog",
      binaries: ["backlog"],
    });
    expect(trackerEntry(environment, "jira")).toMatchObject({ installed: true, binary: "jira", binaries: ["jira"] });
  });

  test("the workspace marker names the new .opum/tasks/workspace.toml and accepts the legacy one", () => {
    const entry = trackerEntry(detectTrackerEnvironment("/repo", whichFrom([])), "quest");
    expect(entry?.marker).toBe(".opum/tasks/workspace.toml");
    expect(entry?.markers).toEqual([".opum/tasks/workspace.toml", ".quest/workspace.toml"]);
  });
});

/**
 * The contract exists in two places — the exported constants and the prose doc opum-e2e reads — and
 * the two must not drift. The literals here are the CONTRACT (what a consumer may depend on): each
 * exported constant must equal its literal, and the doc must name that literal. Renaming a constant
 * or rewording the doc therefore reddens the suite instead of silently moving the contract.
 */
describe("OCTX-839: the contract doc and the exported constants name the same strings", () => {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "reference", "tracker-binary-contract.md"), "utf8");
  const CONTRACT_BINARY_ORDER = ["opum-tasks", "quest"] as const;
  const CONTRACT_REFUSAL_CODE = "tracker.unavailable";
  // Exactly what opum-e2e pins: input.code, input.probed and the error_type. NOT input.binary's
  // absent value and not the message or remedy text, which F1 leaves free to change.
  const CONTRACT_REFUSAL_FIELDS = ["not_found", "input.code", "input.probed"];

  test("the exported probe order is the documented order", () => {
    expect([...TRACKER_BINARY_NAMES]).toEqual([...CONTRACT_BINARY_ORDER]);
    for (const name of CONTRACT_BINARY_ORDER) expect(doc).toContain(`\`${name}\``);
  });

  test("the exported refusal code is the documented code", () => {
    expect(TRACKER_UNAVAILABLE_CODE).toBe(CONTRACT_REFUSAL_CODE);
    // The TABLE ROW, not merely an occurrence: the literal also appears in prose, so a bare
    // toContain would stay green while the field/value table drifted away from the code.
    expect(doc).toContain("| `input.code` | `tracker.unavailable` |");
  });

  test("the doc names every refusal field a consumer asserts", () => {
    for (const field of CONTRACT_REFUSAL_FIELDS) expect(doc).toContain(`\`${field}\``);
  });
});
