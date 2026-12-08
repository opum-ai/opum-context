/**
 * OCTX-828 / DEC-317 Q5: every environment variable the module reads has an `OPUM_CONTEXT_*`
 * primary; the legacy `LORE_*` name is still honoured until at least 2027-04-01; the primary wins
 * when both are set; a legacy-only read prints one deprecation line on stderr and nothing on stdout.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { agentPluginsOff } from "../src/adapters/agent-plugins";
import { BACKLOG_TIMEOUT_ENV_VAR } from "../src/adapters/backlog";
import {
  QUEST_ACCOUNTABLE_HUMAN_ENV_VAR,
  QUEST_ACTOR_ENV_VAR,
  QUEST_ACTOR_KIND_ENV_VAR,
  QUEST_TIMEOUT_ENV_VAR,
} from "../src/adapters/quest";
import { ADVISORY_ENV_INPUTS } from "../src/core/advisory-lock";
import { legacyEnvName, MODULE_ENV_PREFIX, readModuleEnv, resetModuleEnvNoticesForTest } from "../src/core/env";

/** Every variable the module reads, by its primary name. */
const PRIMARY_NAMES = [
  QUEST_TIMEOUT_ENV_VAR,
  QUEST_ACTOR_ENV_VAR,
  QUEST_ACTOR_KIND_ENV_VAR,
  QUEST_ACCOUNTABLE_HUMAN_ENV_VAR,
  BACKLOG_TIMEOUT_ENV_VAR,
  "OPUM_CONTEXT_AGENT_PLUGINS",
  "OPUM_CONTEXT_AGENT_PLUGINS_TIMEOUT_MS",
  "OPUM_CONTEXT_AGENT_PLUGINS_UPDATE_TIMEOUT_MS",
  "OPUM_CONTEXT_CONFLUENCE_TOKEN",
  "OPUM_CONTEXT_INTERNAL_PACKAGE_QUALIFICATION",
] as const;

let stderrText = "";
let stderrSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  stderrText = "";
  resetModuleEnvNoticesForTest();
  stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderrText += String(chunk);
    return true;
  }) as typeof process.stderr.write);
});

afterEach(() => {
  stderrSpy.mockRestore();
});

describe("OCTX-828: OPUM_CONTEXT_* primary, LORE_* honoured", () => {
  test("every primary name carries the module prefix and maps to a LORE_ twin", () => {
    for (const name of PRIMARY_NAMES) {
      expect(name.startsWith(MODULE_ENV_PREFIX)).toBe(true);
      expect(legacyEnvName(name)).toBe(`LORE_${name.slice(MODULE_ENV_PREFIX.length)}`);
    }
  });

  test("a name outside the module prefix is refused rather than silently mapped", () => {
    expect(() => legacyEnvName("LORE_QUEST_ACTOR")).toThrow();
  });

  test("with both names set to different values the primary wins, and nothing is printed", () => {
    for (const name of PRIMARY_NAMES) {
      const env = { [name]: "primary", [legacyEnvName(name)]: "legacy" };
      expect(readModuleEnv(name, env)).toBe("primary");
    }
    expect(stderrText).toBe("");
  });

  test("a legacy-only read still takes effect and prints one notice naming both names", () => {
    for (const name of PRIMARY_NAMES) {
      const legacy = legacyEnvName(name);
      expect(readModuleEnv(name, { [legacy]: "legacy" })).toBe("legacy");
      expect(stderrText).toContain(`Warning: ${legacy} is deprecated; use ${name} instead`);
      expect(stderrText).toContain("2027-04-01");
    }
    expect(stderrText.trim().split("\n")).toHaveLength(PRIMARY_NAMES.length);
  });

  test("the notice is once per legacy name per process", () => {
    const name = QUEST_ACTOR_ENV_VAR;
    readModuleEnv(name, { [legacyEnvName(name)]: "a" });
    readModuleEnv(name, { [legacyEnvName(name)]: "a" });
    expect(stderrText.trim().split("\n")).toHaveLength(1);
  });

  test("neither name set returns undefined and prints nothing", () => {
    for (const name of PRIMARY_NAMES) {
      expect(readModuleEnv(name, {})).toBeUndefined();
    }
    expect(stderrText).toBe("");
  });

  test("an empty primary still wins over the legacy name (set, not truthy)", () => {
    expect(readModuleEnv(QUEST_ACTOR_ENV_VAR, { [QUEST_ACTOR_ENV_VAR]: "", LORE_QUEST_ACTOR: "x" })).toBe("");
  });

  test("end to end: LORE_AGENT_PLUGINS=off alone still switches detection off, OPUM_CONTEXT_ wins", () => {
    expect(agentPluginsOff({ LORE_AGENT_PLUGINS: "off" })).toBe(true);
    expect(agentPluginsOff({ OPUM_CONTEXT_AGENT_PLUGINS: "off" })).toBe(true);
    expect(agentPluginsOff({ OPUM_CONTEXT_AGENT_PLUGINS: "on", LORE_AGENT_PLUGINS: "off" })).toBe(false);
  });

  test("the advisory reuse key hashes only primary names", () => {
    expect(ADVISORY_ENV_INPUTS.length).toBeGreaterThan(0);
    for (const name of ADVISORY_ENV_INPUTS) {
      expect(name.startsWith(MODULE_ENV_PREFIX)).toBe(true);
    }
  });
});
