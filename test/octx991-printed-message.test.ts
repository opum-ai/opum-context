/**
 * The `printedMessage` seam (OCTX-991): a LoreError may carry an authored multi-line text that
 * REPLACES `message` in printed text mode only. The `--json` envelope keeps the single-line
 * `message`, and an error without the field renders exactly as it always did.
 */
import { describe, expect, test } from "bun:test";
import { formatErrorText, LoreError, reportError, toErrorEnvelope } from "../src/errors";
import { capture } from "./helpers";

describe("the printedMessage seam (OCTX-991)", () => {
  test("text mode prints the authored lines under the one error: prefix", () => {
    const text = formatErrorText(
      new LoreError("drift", "the head", "the hint", undefined, undefined, "the head\n  first line\n  second line"),
    );
    expect(text).toBe("error: the head\n  first line\n  second line\nhint: the hint");
  });

  test("the --json envelope keeps the single-line message and the hint", () => {
    const envelope = toErrorEnvelope(
      new LoreError("drift", "the head", "the hint", undefined, undefined, "the head\n  first line"),
    );
    expect(envelope).toEqual({ error_type: "drift", message: "the head", hint: "the hint", principal: null });
  });

  test("reportError writes the multi-line text to stderr and returns the exit code", () => {
    const stderr = capture();
    const code = reportError(
      new LoreError("drift", "the head", "the hint", undefined, undefined, "the head\n  first line"),
      { json: false, stderr },
    );
    expect(code).toBe(6);
    expect(stderr.text()).toBe("error: the head\n  first line\nhint: the hint\n");
  });

  test("without the field a multi-line message still collapses to one line (§5.4 unchanged)", () => {
    const stderr = capture();
    const code = reportError(new LoreError("validation", "first\nsecond", "fix a\nfix b"), { json: false, stderr });
    expect(code).toBe(6);
    expect(stderr.text()).toBe("error: first second\nhint: fix a fix b\n");
  });
});
