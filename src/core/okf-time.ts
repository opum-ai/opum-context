const DAY = /^(\d{4}-\d{2}-\d{2})/;
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Epoch ms of an OKF timestamp. A date means the start of that UTC day. Null when it is neither form. */
export function okfInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const day = DAY.exec(value)?.[1];
  if (day === undefined) return null;
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  if (value === day) return midnight;
  if (!DATE_TIME.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}
