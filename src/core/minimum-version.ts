/**
 * OCTX-994: the lowest version that may write to a project, set by hand as `[format] minimum`
 * in the active `config.toml`. Opum Context never writes the setting.
 *
 * Only a setting stops a write. A file that can't be opened, or can't be read as TOML and shows
 * no sign of a minimum, stops nothing and is named in one warning.
 */
import { join } from "node:path";
import { errnoCode, LoreError } from "../errors";
import { VERSION } from "../meta";
import { type DataDirectoryKind, LEGACY_DATA_DIRECTORY, rebaseDataPath } from "./data-directory";
import { noteSettingsWarning, readSettingsText } from "./settings-run";

/** What the active settings file says, as far as writing is concerned. */
export interface ProjectSettings {
  readonly file: string;
  /** Absent: no setting. Null: there is one, or a sign of one, that can't be read. */
  readonly minimum?: string | null;
  /** The file is there and could not be opened. */
  readonly unopened?: true;
  /** The file can't be read as TOML: `number` when only a whole number beyond 2^53 stops it. */
  readonly unparsed?: "toml" | "number";
}

const NUMBER = "(?:0|[1-9]\\d*)";
const IDENTIFIER = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const FULL_VERSION = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  "u",
);

const order = <T>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/** Semver precedence of one identifier: numbers as numbers, and below words. */
function identifierOrder(a: string, b: string): number {
  const aNumber = /^\d+$/u.test(a);
  const bNumber = /^\d+$/u.test(b);
  if (aNumber && bNumber) return order(BigInt(a), BigInt(b));
  if (aNumber !== bNumber) return aNumber ? -1 : 1;
  return order(a, b);
}

/** Semver order of two full versions; build data after `+` is ignored. */
export function compareVersions(left: string, right: string): number {
  const a = FULL_VERSION.exec(left);
  const b = FULL_VERSION.exec(right);
  if (a === null || b === null) throw new Error("not a full version");
  for (const at of [1, 2, 3]) {
    const found = identifierOrder(a[at] as string, b[at] as string);
    if (found !== 0) return found;
  }
  const aPre = a[4]?.split(".") ?? [];
  const bPre = b[4]?.split(".") ?? [];
  // A pre-release comes before its release.
  if (aPre.length === 0 || bPre.length === 0) return order(bPre.length, 0) - order(aPre.length, 0);
  for (let at = 0; at < Math.min(aPre.length, bPre.length); at += 1) {
    const found = identifierOrder(aPre[at] as string, bPre[at] as string);
    if (found !== 0) return found;
  }
  return order(aPre.length, bPre.length);
}

const FORMAT = `(?:format|"format"|'format')`;
/** `[format]`, also without its closing bracket. */
const FORMAT_HEADER = new RegExp(`^\\s*\\[\\s*${FORMAT}\\s*(?:\\]|#|$)`, "u");
/** `format.minimum` or `format = {`. */
const FORMAT_KEY = new RegExp(
  `^\\s*${FORMAT}\\s*(?:\\.\\s*(?:minimum|"minimum"|'minimum')(?![A-Za-z0-9_-])|=\\s*\\{)`,
  "u",
);
const KEY = `(?:[A-Za-z0-9_-]+|"[^"]*"|'[^']*')`;
/** A line that opens any table. */
const HEADER = new RegExp(`^\\s*\\[\\[?\\s*${KEY}(?:\\s*\\.\\s*${KEY})*\\s*(?:\\]\\]?)?\\s*(?:#.*)?$`, "u");
/** A comment or a string; only a multi-line string can hold lines that look like settings. */
const COMMENT_OR_STRING =
  /#[^\n]*|"""(?:\\[\s\S]|(?!""")[^\\])*(?:"{3,}|\\?$)|'''[\s\S]*?(?:'{3,}|$)|"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?/gu;
/** A comment or a string, kept as it is, or else a whole number (group 1). */
const COMMENT_STRING_OR_NUMBER = new RegExp(
  `${COMMENT_OR_STRING.source}|(?<![\\w.+-])([+-]?(?:0[xob][0-9A-Fa-f_]+|\\d[\\d_]*))(?![\\w.:-])`,
  "gu",
);

/** Whether a file that does not parse seems to set a minimum version. */
function seemsToSetMinimum(text: string): boolean {
  const lines = text.replace(COMMENT_OR_STRING, (found) =>
    found.startsWith('"""') || found.startsWith("'''") ? '""' : found,
  );
  let beforeTables = true;
  for (const line of lines.split(/\r?\n/u)) {
    if (FORMAT_HEADER.test(line)) return true;
    if (HEADER.test(line)) beforeTables = false;
    else if (beforeTables && FORMAT_KEY.test(line)) return true;
  }
  return false;
}

/**
 * Why a file does not parse. The parser's message is left out, since it can repeat the file; a
 * large number is the cause when the text parses with each such number in quotes.
 */
function unparsedCause(text: string): "toml" | "number" {
  const quoted = text.replace(COMMENT_STRING_OR_NUMBER, (found, number: string | undefined) => {
    if (number === undefined) return found;
    const size = Math.abs(Number(number.replace(/^[+-]|_/gu, "")));
    return size > Number.MAX_SAFE_INTEGER ? `"${found}"` : found;
  });
  if (quoted === text) return "toml";
  try {
    Bun.TOML.parse(quoted);
    return "number";
  } catch {
    return "toml";
  }
}

const TOML_REASON = {
  toml: "can't be read as TOML",
  number: "can't be read as TOML: a whole number beyond 2^53 must be written in quotes",
} as const;

/** Read the active settings file of `root`. It never throws over the file. */
export function readProjectSettings(root: string, kind: DataDirectoryKind): ProjectSettings {
  const file = rebaseDataPath(kind, `${LEGACY_DATA_DIRECTORY}/config.toml`);
  let text: string;
  try {
    text = readSettingsText(join(root, file)).replace(/^\uFEFF+/u, "");
  } catch (error) {
    const code = errnoCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? { file } : { file, unopened: true };
  }
  let document: Record<string, unknown>;
  try {
    document = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch {
    const unparsed = unparsedCause(text);
    return seemsToSetMinimum(text) ? { file, unparsed, minimum: null } : { file, unparsed };
  }
  const format = document.format;
  // A `format` that isn't a table is the project's own key.
  if (typeof format !== "object" || format === null || Array.isArray(format)) return { file };
  if (!Object.hasOwn(format, "minimum")) return { file };
  const minimum = (format as { minimum?: unknown }).minimum;
  return { file, minimum: typeof minimum === "string" ? minimum : null };
}

/** The refusal of a write by this version, or null. A value that is no version is not shown. */
export function minimumRefusal(
  { file, minimum, unparsed }: ProjectSettings,
  version: string = VERSION,
): LoreError | null {
  if (minimum === undefined) return null;
  const full = minimum !== null && FULL_VERSION.test(minimum);
  if (full && compareVersions(version, minimum) >= 0) return null;
  const shown = full ? minimum.slice(0, 80) : null;
  const unread = `the minimum version for writing can't be read ([format] minimum in ${file}).`;
  return new LoreError(
    "drift",
    shown === null
      ? unparsed === undefined
        ? `${unread} Give a full version such as "1.2.3", or remove the setting.`
        : `${unread} The file ${TOML_REASON[unparsed]}. Correct the file, or remove the setting.`
      : `this project needs Opum Context ${shown} or newer to write, and this is ${version} ([format] minimum in ${file})`,
    shown === null
      ? "correct or remove the setting, then retry; reading still works"
      : "update with `npm install -g @opum-ai/context@latest`; reading still works",
    { reason: "minimum_version", file, minimum: shown, version },
  );
}

const unopenedLine = (file: string): string =>
  `warning: ${file} could not be opened, so its settings, and a minimum version if there is one, were not read.`;

/** Stop a write the project's minimum forbids; else note why a minimum could not be looked at. */
export function checkMinimumForWrite(root: string, kind: DataDirectoryKind): void {
  const settings = readProjectSettings(root, kind);
  const refusal = minimumRefusal(settings);
  if (refusal !== null) throw refusal;
  const { file, unopened, unparsed } = settings;
  if (unopened) noteSettingsWarning(file, unopenedLine(file));
  if (unparsed !== undefined) {
    noteSettingsWarning(
      file,
      `warning: ${file} ${TOML_REASON[unparsed]}. A minimum version for writing, if there is one, was not read.`,
    );
  }
}

/**
 * The warning of a run that writes nothing: `query` and `read` name a file they could not read,
 * `check` and a `--dry-run` say that writing is refused.
 */
export function noteForRead(root: string, kind: DataDirectoryKind, command: string, dryRun: boolean): void {
  const reads = command === "query" || command === "read";
  if (!reads && command !== "check" && !dryRun) return;
  const settings = readProjectSettings(root, kind);
  const { file, unopened, unparsed } = settings;
  if (reads) {
    if (unopened) noteSettingsWarning(file, unopenedLine(file));
    if (unparsed !== undefined) {
      noteSettingsWarning(
        file,
        `warning: ${file} ${TOML_REASON[unparsed]}; this result does not depend on it, but commands that need the settings, such as sync, stop until it is fixed`,
      );
    }
    return;
  }
  const refusal = minimumRefusal(settings);
  if (refusal === null) return;
  const lead = dryRun ? "a real run would be refused: " : "";
  noteSettingsWarning(file, `warning: ${lead}${refusal.message}`);
}
