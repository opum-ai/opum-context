/**
 * OCTX-958: every guide, skill, managed block and context file names `opum-context` in every
 * command, with one fallback line on the older `lore` package, and every printed guide names the
 * command the program was started with.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInstructions } from "../src/commands/instructions";
import { buildNudgeBody, buildSkillDoc } from "../src/core/agent-bridge";
import { buildGeminiContextDoc } from "../src/core/antigravity-bridge";
import { buildCodexNudgeBody, buildCodexSkillDoc } from "../src/core/codex-bridge";
import { PRINTED_COMMAND_VERBS, setStartedName } from "../src/core/command-name";
import { buildHermesContextDoc } from "../src/core/hermes-bridge";
import { INSTRUCTION_TOPICS } from "../src/core/instructions";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const FALLBACK = "If `opum-context` is not found, use `lore`, the name of the older package, with the same arguments.";

const VERBS = PRINTED_COMMAND_VERBS.join("|");
const LORE_COMMAND = new RegExp(`\\blore\\s+(?:--help\\b|<|(?:${VERBS})\\b)`);
const CANONICAL_COMMAND = new RegExp(`\\bopum-context\\s+(?:--help\\b|<|(?:${VERBS})\\b)`);
const countCanonical = (text: string): number => (text.match(new RegExp(CANONICAL_COMMAND.source, "g")) ?? []).length;

afterEach(() => {
  setStartedName(false);
});

describe("OCTX-958 fixed text names opum-context, with one fallback line", () => {
  const guides = INSTRUCTION_TOPICS.flatMap((topic) => [`${topic.title}\n${topic.body}`]);
  const skills: ReadonlyArray<[string, string]> = [
    ["claude repo skill", buildSkillDoc("repo")],
    ["claude plugin skill", buildSkillDoc("plugin")],
    ["codex skill", buildCodexSkillDoc()],
  ];
  const blocks: ReadonlyArray<[string, string]> = [
    ["claude nudge", buildNudgeBody("repo")],
    ["claude plugin nudge", buildNudgeBody("plugin")],
    ["codex nudge", buildCodexNudgeBody()],
  ];
  const contexts: ReadonlyArray<[string, string]> = [
    ["hermes context", buildHermesContextDoc()],
    ["gemini context", buildGeminiContextDoc()],
  ];
  const generated = [...skills, ...blocks, ...contexts];
  const all = [...guides, ...generated.map(([, text]) => text)];

  test("builds every guide, skill, block and context file and finds enough commands", () => {
    expect(guides.length).toBe(INSTRUCTION_TOPICS.length);
    expect(generated.length).toBe(8);
    const commands = all.reduce((total, text) => total + countCanonical(text), 0);
    expect(commands).toBeGreaterThan(50);
  });

  test("no fixed text has a lore command except the one fallback line of each generated file", () => {
    for (const text of guides) {
      expect(text.replaceAll(FALLBACK, "")).not.toMatch(LORE_COMMAND);
    }
    for (const [name, text] of generated) {
      const count = text.split(FALLBACK).length - 1;
      expect({ name, fallbackLines: count }).toEqual({ name, fallbackLines: 1 });
      expect({ name, loreCommand: LORE_COMMAND.test(text.replaceAll(FALLBACK, "")) }).toEqual({
        name,
        loreCommand: false,
      });
    }
  });
});

describe("OCTX-958 printed guides name the started command", () => {
  function printed(topicKey: string, mode: OutputContext["mode"], root?: string): string {
    const stdout = capture();
    const code = runInstructions({ root, output: { mode, color: false }, args: [topicKey], stdout });
    expect(code).toBe(0);
    const output = stdout.text();
    if (mode !== "json") return output;
    const data = (
      JSON.parse(output) as {
        data: { title: string; body: string; topics: Array<{ key: string; title: string }> };
      }
    ).data;
    return [data.title, data.body, ...data.topics.map((topic) => topic.title)].join("\n");
  }

  test("started as lore, every printed guide says lore and never opum-context <command>", () => {
    setStartedName(true);
    for (const topic of INSTRUCTION_TOPICS) {
      for (const mode of ["json", "plain", "pretty"] as const) {
        const text = printed(topic.key, mode);
        expect({ topic: topic.key, mode, hasLore: LORE_COMMAND.test(text) }).toEqual({
          topic: topic.key,
          mode,
          hasLore: true,
        });
        expect({ topic: topic.key, mode, hasNew: CANONICAL_COMMAND.test(text) }).toEqual({
          topic: topic.key,
          mode,
          hasNew: false,
        });
      }
    }
  });

  test("started as opum-context, every printed guide says opum-context <command> and never lore", () => {
    setStartedName(false);
    for (const topic of INSTRUCTION_TOPICS) {
      for (const mode of ["json", "plain", "pretty"] as const) {
        const text = printed(topic.key, mode);
        expect({ topic: topic.key, mode, hasNew: CANONICAL_COMMAND.test(text) }).toEqual({
          topic: topic.key,
          mode,
          hasNew: true,
        });
        expect({ topic: topic.key, mode, hasLore: LORE_COMMAND.test(text) }).toEqual({
          topic: topic.key,
          mode,
          hasLore: false,
        });
      }
    }
  });
});

describe("OCTX-958 every printed guide names the data folder in use", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** Topics whose guide text names at least one data-directory path. */
  const DATA_PATH_TOPICS = new Set(["check", "validation", "types", "workspace", "agents"]);

  function fixture(layout: "new" | "legacy" | "outside"): { readonly root: string; readonly expected: string } {
    const root = mkdtempSync(join(tmpdir(), `octx958-guide-data-${layout}-`));
    roots.push(root);
    if (layout === "new") mkdirSync(join(root, ".opum/context"), { recursive: true });
    if (layout === "legacy") mkdirSync(join(root, ".lore"), { recursive: true });
    return { root, expected: layout === "legacy" ? ".lore/" : ".opum/context/" };
  }

  function printed(topicKey: string, mode: OutputContext["mode"], root: string): { text: string; body: string } {
    const stdout = capture();
    const code = runInstructions({ root, output: { mode, color: false }, args: [topicKey], stdout });
    expect(code).toBe(0);
    const output = stdout.text();
    if (mode !== "json") {
      return { text: output, body: output.slice(output.indexOf("\n\n") + 2).replace(/\n+$/u, "") };
    }
    const data = (
      JSON.parse(output) as {
        data: { title: string; body: string; topics: Array<{ key: string; title: string }> };
      }
    ).data;
    return { text: [data.title, data.body, ...data.topics.map((topic) => topic.title)].join("\n"), body: data.body };
  }

  test("all topics: no old path in a new or outside repository, no new path in a legacy one", () => {
    const layouts = [
      { name: "new", ...fixture("new") },
      { name: "legacy", ...fixture("legacy") },
      { name: "outside", ...fixture("outside") },
    ] as const;
    for (const layout of layouts) {
      for (const topic of INSTRUCTION_TOPICS) {
        for (const mode of ["json", "plain", "pretty"] as const) {
          const { text } = printed(topic.key, mode, layout.root);
          if (layout.name === "legacy") {
            expect({ topic: topic.key, mode, hasNew: text.includes(".opum/context") }).toEqual({
              topic: topic.key,
              mode,
              hasNew: false,
            });
          } else {
            expect({ topic: topic.key, mode, hasOld: text.includes(".lore") }).toEqual({
              topic: topic.key,
              mode,
              hasOld: false,
            });
          }
          if (DATA_PATH_TOPICS.has(topic.key)) {
            expect({ topic: topic.key, mode, hasExpected: text.includes(layout.expected) }).toEqual({
              topic: topic.key,
              mode,
              hasExpected: true,
            });
          }
        }
      }
    }
  });

  test("--json carries the same resolved body as plain", () => {
    for (const layout of [fixture("new"), fixture("legacy")] as const) {
      for (const topic of INSTRUCTION_TOPICS) {
        const plain = printed(topic.key, "plain", layout.root);
        const json = printed(topic.key, "json", layout.root);
        expect({ topic: topic.key, sameBody: json.body === plain.body }).toEqual({
          topic: topic.key,
          sameBody: true,
        });
      }
    }
  });
});
