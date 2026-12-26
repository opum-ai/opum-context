/** The two places a zod upgrade may not change behaviour: accepted date-times and generated JSON Schema. */

import { z } from "zod";

// zod 4.4.3's pattern, kept because later releases refuse a date-time without seconds and print another pattern.
const DATETIME_PATTERN =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$/;

/** An ISO-8601 date-time with `Z` or an offset; seconds are optional. */
export function isoDateTime() {
  // A variable, not a literal: zod reads `pattern` at run time but its parameter type leaves it out.
  const params = { offset: true, pattern: DATETIME_PATTERN };
  return z.iso.datetime(params);
}

const KEEP = "x-keep-any-of";

function unmarked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarked);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      // Only the marker is `true`; a project's own field of that name is an object.
      .filter(([key, member]) => !(key === KEEP && member === true))
      .map(([key, member]) => [key, unmarked(member)]),
  );
}

/**
 * Draft-7 JSON Schema that keeps `anyOf` for unions of bare types. zod shortens those to a `type` array
 * after `override` runs, and only for branches holding `type` alone, so a temporary key on every node
 * stops it, including for nested unions that could not be rebuilt afterwards.
 */
export function toDraft7(schema: z.ZodType): Record<string, unknown> {
  const marked = z.toJSONSchema(schema, {
    target: "draft-7",
    override: ({ jsonSchema }) => {
      (jsonSchema as Record<string, unknown>)[KEEP] = true;
    },
  });
  return unmarked(marked) as Record<string, unknown>;
}
