/**
 * okf-old-bundles-answers.test.ts — replay the recorded answers old OKF bundles give.
 *
 * A committed golden (`test/fixtures/okf-old-bundles/answers.json`) records what `query`,
 * `query --field`, `query --tag`, `query --status`, `context`, `agent context`, `export`,
 * `scaffold`, `new`, the explorer summaries and `query --field` on a number, boolean and null
 * answer and write on OKF 0.2, OKF 0.1 and versionless bundles, and what `init`, `scaffold mkdocs`
 * and `backlog adopt` do over a root index that cannot be read as a declaration. Any difference
 * means behaviour for an old bundle changed and needs a decision, not a new recording.
 *
 * The recorder also runs as a child process with another PATH, HOME, time zone and locale: the
 * recording must not depend on the machine it was made on.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  normalize,
  OKF_OLD_ANSWER_BUNDLES,
  OKF_OLD_ANSWER_CASES,
  OKF_UNREADABLE_CASES,
  OKF_UNREADABLE_ROOTS,
  type OkfOldAnswerBundle,
  type OkfOldAnswerCase,
  type OkfUnreadableCase,
  type OkfUnreadableRoot,
  type RecordedAnswer,
  recordOkfOldAnswer,
  recordOkfUnreadableAnswer,
} from "./support/okf-old-answers";

type Golden = Record<OkfOldAnswerBundle, Record<OkfOldAnswerCase, RecordedAnswer>> &
  Record<OkfUnreadableRoot, Record<OkfUnreadableCase, RecordedAnswer>>;

const GOLDEN_PATH = join(import.meta.dir, "fixtures", "okf-old-bundles", "answers.json");
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Golden;
const RECORDER_PATH = join(import.meta.dir, "support", "record-okf-old-answers.ts");
/** The system folders only; bun is started by its absolute path. */
const SYSTEM_PATH =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32")
    : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);

describe("okf-old-bundles answers", () => {
  for (const bundle of OKF_OLD_ANSWER_BUNDLES) {
    for (const commandCase of OKF_OLD_ANSWER_CASES) {
      test(`${commandCase} on ${bundle} gives the recorded answer`, async () => {
        const actual = await recordOkfOldAnswer(bundle, commandCase);
        expect(actual).toEqual(golden[bundle][commandCase]);
      });
    }
  }

  for (const variant of OKF_UNREADABLE_ROOTS) {
    for (const commandCase of OKF_UNREADABLE_CASES) {
      test(`${commandCase} on a ${variant} root index gives the recorded answer`, async () => {
        const actual = await recordOkfUnreadableAnswer(variant, commandCase);
        expect(actual).toEqual(golden[variant][commandCase]);
      });
    }
  }

  const machines: Record<string, (dir: string) => Record<string, string>> = {
    "a PATH with only the system folders and an empty HOME": (dir) => ({
      PATH: SYSTEM_PATH,
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: dir,
    }),
    "every tracker on the PATH": (dir) => {
      for (const name of ["opum-tasks", "quest", "backlog", "jira"]) {
        writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        writeFileSync(join(dir, `${name}.cmd`), "@exit /b 1\r\n");
      }
      return { PATH: [dir, SYSTEM_PATH].join(delimiter) };
    },
    "TZ=Asia/Tokyo": () => ({ TZ: "Asia/Tokyo" }),
    "LC_ALL=C": () => ({ LC_ALL: "C" }),
  };
  for (const [name, variables] of Object.entries(machines)) {
    test(`a machine with ${name} records the same answers`, () => {
      const dir = mkdtempSync(join(tmpdir(), "lore-okf-old-machine-"));
      try {
        const changes = variables(dir);
        // Windows names the variable `Path`, so an old spelling must not stay beside the new one.
        const kept = Object.entries(process.env).filter(
          ([key]) => !Object.keys(changes).some((changed) => changed.toLowerCase() === key.toLowerCase()),
        );
        const out = join(dir, "out", "answers.json");
        const child = Bun.spawnSync([process.execPath, "run", RECORDER_PATH, out], {
          env: { ...Object.fromEntries(kept), ...changes },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(child.stderr.toString()).toBe("");
        expect(child.exitCode).toBe(0);
        expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(golden);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test("the temporary root is replaced in plain and in JSON-escaped form", () => {
    for (const root of ["/tmp/x/site", "C:\\Users\\x\\site"]) {
      expect(normalize(JSON.stringify({ root }), root)).toBe('{"root":"<ROOT>"}');
      expect(normalize(`in ${root}`, root)).toBe("in <ROOT>");
    }
  });

  test("the recording covers 3 bundles, 3 unreadable roots and every case and no case is empty", () => {
    expect(OKF_UNREADABLE_ROOTS).toHaveLength(3);
    for (const variant of OKF_UNREADABLE_ROOTS) {
      expect(Object.keys(golden[variant])).toEqual([...OKF_UNREADABLE_CASES]);
      for (const commandCase of OKF_UNREADABLE_CASES) {
        expect(golden[variant][commandCase].exit).toBe(0);
        expect(golden[variant][commandCase].stdout.length).toBeGreaterThan(0);
      }
    }
    expect(OKF_OLD_ANSWER_BUNDLES).toHaveLength(3);
    expect(OKF_OLD_ANSWER_CASES).toEqual([
      "query",
      "query --field",
      "query --tag",
      "query --status",
      "context",
      "agent context",
      "export",
      "scaffold",
      "scaffold docusaurus",
      "scaffold obsidian",
      "new",
      "explorer summaries",
      "query --field number",
      "query --field boolean",
      "query --field null",
    ]);
    expect(Object.keys(golden)).toEqual([...OKF_OLD_ANSWER_BUNDLES, ...OKF_UNREADABLE_ROOTS]);
    for (const bundle of OKF_OLD_ANSWER_BUNDLES) {
      expect(Object.keys(golden[bundle])).toEqual([...OKF_OLD_ANSWER_CASES]);
      for (const commandCase of OKF_OLD_ANSWER_CASES) {
        expect(golden[bundle][commandCase].exit).toBe(0);
        expect(golden[bundle][commandCase].stdout.length).toBeGreaterThan(0);
      }
    }
  });
});
