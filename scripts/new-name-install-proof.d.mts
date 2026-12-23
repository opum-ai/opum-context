// Types for the OCTX-958 clean-install proof (scripts/new-name-install-proof.mjs).
export const COMMAND_BINARIES: readonly string[];
export const MINIMUM_COMMANDS: Readonly<{
  pluginSkill: number;
  generatedSkill: number;
  managedBlock: number;
  contextFile: number;
  guide: number;
}>;
export const PLACEHOLDER: RegExp;
export const FALLBACK_LINE: string;
export const PLUGIN_SKILL_REL_PATH: string;
export function normalizeCommandText(raw: string): string;
export function extractCommands(text: string): string[];
export function isFallbackLine(line: string): boolean;
export function findFallbackLines(text: string): string[];
export function replaceCommandName(command: string, name?: string): string;
export function findPluginSkillInPackage(packageRoot: string | null): string | null;
export function selectPluginSkill(input: {
  explicit?: string | null;
  packedPackageRoot?: string | null;
  repoRoot: string;
}): { path: string; source: "explicit" | "packed-package" | "repository"; message: string };
export function judgeText(input: {
  source: string;
  text: string;
  minimum: number;
  expectedName?: string;
  requireFallback?: boolean;
}): { commands: string[]; failures: string[] };
export function parseTopicKeys(text: string): string[];
