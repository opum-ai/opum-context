export const ALIAS_DIRECTORY: string;
export function partitionNpmDirectories(
  entries: readonly string[],
  declaredPlatforms: readonly string[],
): { platforms: string[]; strays: string[]; aliasPresent: boolean };
