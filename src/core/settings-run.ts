/**
 * OCTX-994: what one command run knows about `config.toml`: the text it read, once, and the one
 * warning it owes stderr. Outside a run (a direct `loadConfig` caller) nothing is kept.
 */
import { readFileSync } from "node:fs";

type Read = { readonly text: string } | { readonly error: unknown };

export interface SettingsWarning {
  readonly file: string;
  readonly line: string;
}

let texts: Map<string, Read> | null = null;
let warning: SettingsWarning | null = null;

export function openSettingsRun(): void {
  texts = new Map();
  warning = null;
}

/** End the run and hand back the warning it owes, if any. */
export function closeSettingsRun(): SettingsWarning | null {
  const owed = warning;
  texts = null;
  warning = null;
  return owed;
}

/** The text of the settings file at `path`; a failed read throws its own error, every time. */
export function readSettingsText(path: string): string {
  let read = texts?.get(path);
  if (read === undefined) {
    try {
      read = { text: readFileSync(path, "utf8") };
    } catch (error) {
      read = { error };
    }
    texts?.set(path, read);
  }
  if ("error" in read) throw read.error;
  return read.text;
}

/** Read again from here on: the run has written settings itself. */
export function forgetSettingsTexts(): void {
  texts?.clear();
}

/** Forget the texts and the warning taken from them: the run waited, and they may be old. */
export function restartSettingsRun(): void {
  texts?.clear();
  warning = null;
}

/** One warning per run; the first one stands. */
export function noteSettingsWarning(file: string, line: string): void {
  if (texts !== null) warning ??= { file, line };
}

export function hasSettingsWarning(): boolean {
  return warning !== null;
}
