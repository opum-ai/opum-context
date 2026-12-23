/**
 * commands/instructions.ts — `lore instructions [<topic>]` (cli-surface §instructions).
 *
 * The thin, read-only layer over the static topic registry in
 * `core/instructions.ts`: it parses the one optional positional, looks up the
 * topic, and emits it. There is no bundle to load and no config to read, so
 * unlike most commands this one needs no `WarningCollector`; `root` is read only to
 * name the data folder in use (OCTX-958) in the printed guide text, including `--json`.
 *
 * With no `<topic>` it prints `overview` (the canonical loop + a topic index);
 * an unrecognized `<topic>` is a `not_found` error (exit 3) whose hint lists
 * the valid keys. Argument parsing goes through `args.ts`'s shared Commander parser
 * with no known flags, so any `-`-prefixed token or a second positional is a
 * `usage` error (exit 2), matching every other command's strict parsing.
 */

import { rebaseDataPathsInText } from "../adapters/data-directory";
import { inStartedName, startedName } from "../core/command-name";
import { findInstructionTopic, INSTRUCTION_TOPICS, type InstructionTopic } from "../core/instructions";
import { ANSI, EXIT_OK, LoreError, paint, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable } from "../output";
import { parseCommandArgs, usage } from "./args";

/** Options for {@link runInstructions}; the streams are injectable for tests. */
export interface InstructionsOptions {
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** Repository root whose data directory the printed paths name; defaults to `process.cwd()`. */
  root?: string;
}

/** The `instructions.text` payload: the requested topic plus the full topic index, so a `--json` caller can discover the other keys without a second request. */
export interface InstructionsData {
  /** The topic actually served (`overview` when no `<topic>` was given). */
  topic: string;
  /** The topic's one-line heading. */
  title: string;
  /** The topic's full guidance body. */
  body: string;
  /** Every topic `lore instructions` can serve, in index order. */
  topics: ReadonlyArray<{ key: string; title: string }>;
}

/** Run `lore instructions`: parse the optional `<topic>`, look it up, emit it, and return `0`. */
export function runInstructions(options: InstructionsOptions): number {
  const key = parseInstructionsArgs(options.args);
  const topic = findInstructionTopic(key);
  if (topic === undefined) {
    const validKeys = INSTRUCTION_TOPICS.map((t) => t.key).join(", ");
    throw new LoreError(
      "not_found",
      `unknown instructions topic "${key}"`,
      `valid topics: ${validKeys}; run \`${startedName()} instructions\` for the overview`,
      { topic: key },
    );
  }
  emit(instructionsRenderable(topic, options.root ?? process.cwd()), options.output, options.stdout);
  return EXIT_OK;
}

/** Parse `instructions`' tokens via the shared parser (no known flags): at most one positional (the topic key, defaulting to `overview`); any flag or second positional is a `usage` error. */
function parseInstructionsArgs(args: readonly string[]): string {
  const { positionals } = parseCommandArgs(args, "instructions");
  if (positionals.length > 1) {
    throw usage(`unexpected argument "${positionals[1]}"`, `run \`${startedName()} instructions [<topic>]\``);
  }
  return positionals[0] ?? "overview";
}

/** Build the `instructions.text` {@link Renderable} for one topic, naming the data folder in use at `root`. */
function instructionsRenderable(topic: InstructionTopic, root: string): Renderable<InstructionsData> {
  const data: InstructionsData = {
    topic: topic.key,
    title: inStartedName(rebaseDataPathsInText(root, topic.title)),
    body: inStartedName(rebaseDataPathsInText(root, topic.body)),
    topics: INSTRUCTION_TOPICS.map(({ key, title }) => ({
      key,
      title: inStartedName(rebaseDataPathsInText(root, title)),
    })),
  };
  return { kind: "instructions.text", data, pretty: renderPretty, plain: renderPlain };
}

/** `<title>` heading (painted when `color`) + a blank line + the body. Shared by pretty/plain so the two differ only in color. */
function render(data: InstructionsData, color: boolean): string {
  return `${paint(data.title, ANSI.green, color)}\n\n${data.body}`;
}

function renderPretty(data: InstructionsData, opts: { color: boolean }): string {
  return render(data, opts.color);
}

function renderPlain(data: InstructionsData): string {
  return render(data, false);
}
