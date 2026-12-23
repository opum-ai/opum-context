/**
 * okf-paths.ts — OKF 0.3 path fields and strict bundle-relative path resolution.
 *
 * A 0.3 bundle's path fields hold OKF paths: a value starting with `/` resolves from the bundle
 * root, any other value from the directory of the page that holds it. Relative paths are
 * normalised from the page's place in the repository (the bundle root, default `docs/`), so a path
 * that walks above the root and back into it still resolves inside. Values that are external (a
 * scheme, a protocol-relative URL, or a bare fragment) or that leave the bundle resolve to `null`,
 * never to a bundle path.
 */

import * as nativePath from "node:path";
import { posix } from "node:path";
import { decodeTarget, isExternalTarget, pathPart } from "./links";
import { ATTESTED_COMPUTATION_TYPE } from "./profile";
import { DOCS_DIR } from "./scaffold";

/** One frontmatter field that holds an OKF path, with its location for diagnostics. */
export interface OkfPathField {
  readonly name: string;
  readonly path: readonly [string, ...(string | number)[]];
  readonly value: string;
}

/**
 * Whether `file` is the root index of the bundle rooted at `bundleRoot`: the `index.md` directly
 * in that folder. Both paths are spelled the same way (both bundle- or repo-relative, or both real
 * native paths); `bundleRoot` is `""` for bundle-relative paths. `lore check` and `lore validate`
 * both ask this. They are compared by the running system's path rules, which on Windows read `\`
 * and `/`, and either case of a drive letter; `path` is injectable for tests.
 */
export function isRootIndexOf(
  bundleRoot: string,
  file: string,
  path: Pick<typeof nativePath, "relative"> = nativePath,
): boolean {
  return path.relative(bundleRoot, file) === "index.md";
}

/** Every OKF path field of one page that holds text, in a fixed order. */
export function okfPathFields(frontmatter: Record<string, unknown>): OkfPathField[] {
  const fields: OkfPathField[] = [];
  const supersededBy = supersededByField(frontmatter.superseded_by);
  if (supersededBy !== null) {
    fields.push({ name: "superseded_by", path: supersededBy.path, value: supersededBy.value });
  }
  const resource = textValue(frontmatter.resource);
  if (resource !== null) {
    fields.push({ name: "resource", path: ["resource"], value: resource });
  }
  const sources = frontmatter.sources;
  if (Array.isArray(sources)) {
    for (let index = 0; index < sources.length; index++) {
      const value = sourceResource(sources[index]);
      if (value !== null) {
        fields.push({
          name: `sources[${index}].resource`,
          path: ["sources", index, "resource"],
          value,
        });
      }
    }
  } else if (isMapping(sources)) {
    const value = sourceResource(sources);
    if (value !== null) {
      fields.push({ name: "sources.resource", path: ["sources", "resource"], value });
    }
  }
  if (frontmatter.type === ATTESTED_COMPUTATION_TYPE) {
    const computation = textValue(frontmatter.computation);
    if (computation !== null) {
      fields.push({ name: "computation", path: ["computation"], value: computation });
    }
    const executor = isMapping(frontmatter.executor) ? textValue(frontmatter.executor.resource) : null;
    if (executor !== null) {
      fields.push({ name: "executor.resource", path: ["executor", "resource"], value: executor });
    }
    const attester = isMapping(frontmatter.attester) ? textValue(frontmatter.attester.resource) : null;
    if (attester !== null) {
      fields.push({ name: "attester.resource", path: ["attester", "resource"], value: attester });
    }
  }
  return fields;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function sourceResource(source: unknown): string | null {
  return isMapping(source) ? textValue(source.resource) : null;
}

function supersededByField(
  value: unknown,
): { readonly path: readonly [string, ...(string | number)[]]; readonly value: string } | null {
  if (typeof value === "string") {
    return value.trim() === "" ? null : { path: ["superseded_by"], value };
  }
  if (Array.isArray(value) && value.length === 1) {
    const only = value[0];
    if (typeof only === "string" && only.trim() !== "") {
      return { path: ["superseded_by", 0], value: only };
    }
  }
  return null;
}

/** Bundle-relative target, or null when the value is external or leaves the bundle. */
export function okfPathTarget(value: string, dir: string, rootName: string = DOCS_DIR): string | null {
  const trimmed = value.trim();
  if (isExternalTarget(trimmed)) return null;
  const decoded = decodeTarget(pathPart(trimmed));
  if (decoded === "") return null;
  // Normalise from the page's place in the repository (bundle root `rootName`, default `docs/`), so
  // a path that steps above the root and back down through it is judged inside rather than as an escape.
  const root = normalizeBundleRoot(rootName);
  const place =
    root === ""
      ? decoded.startsWith("/")
        ? decoded.slice(1)
        : `${dir}/${decoded}`
      : decoded.startsWith("/")
        ? `${root}/${decoded.slice(1)}`
        : `${root}/${dir}/${decoded}`;
  const target = posix.normalize(place);
  if (root === "") {
    if (target === "." || target === ".." || target.startsWith("../") || target.startsWith("/")) return null;
    return target === "" ? null : target;
  }
  if (target === root) return null;
  const prefix = `${root}/`;
  if (!target.startsWith(prefix)) return null;
  const relative = target.slice(prefix.length);
  if (
    relative === "" ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith("../") ||
    relative.startsWith("/")
  ) {
    return null;
  }
  return relative;
}

function normalizeBundleRoot(rootName: string): string {
  const normalized = posix.normalize(rootName.replace(/\\/g, "/"));
  if (normalized === "." || normalized === "/" || normalized === "") return "";
  return normalized.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Whether a path names one of the reserved files, exactly `index.md` or `log.md`. A bundle-relative
 * path always has `/`; for a path of the file system pass the rules of `node:path` itself.
 */
export function isReservedPath(file: string, path: Pick<typeof nativePath, "basename"> = posix): boolean {
  return /^(?:index|log)\.md$/.test(path.basename(file));
}
