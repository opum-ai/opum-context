/**
 * old-agent-files.ts — the exact generated agent files an earlier release wrote, recognised by
 * content digest so a repository carrying an unedited one is updated by the normal command instead
 * of being reported as hand-edited (OCTX-958, opum-doc ruling: "ours, outdated").
 *
 * The fixtures these digests come from are the real files 0.15.1 wrote, copied byte for byte under
 * `test/fixtures/octx958-0.15.1/`. Line endings are normalised the same way the command layer
 * normalises a file before planning it, so a file whose only difference is CRLF line ends is still
 * recognised as unedited.
 */

import { createHash } from "node:crypto";

export type OldAgentFileKind = "claude-skill" | "codex-skill" | "gemini" | "hermes";

export interface OldAgentFileDigest {
  readonly kind: OldAgentFileKind;
  /** The release whose generator wrote these exact bytes. */
  readonly version: string;
  /** SHA-256 of the LF-normalised, BOM-stripped contents. */
  readonly sha256: string;
}

/** One small list of the generated agent files 0.15.1 wrote, with the version each came from. */
export const OLD_AGENT_FILE_DIGESTS: readonly OldAgentFileDigest[] = [
  {
    kind: "claude-skill",
    version: "0.15.1",
    sha256: "990108aaf718a231211d8febbb64fac4a3a3655f796656d6d1d9388528e3af13",
  },
  {
    kind: "codex-skill",
    version: "0.15.1",
    sha256: "2feecfbd9d4c41a45775cd68012a7b15f16fc5810ac9cd8023bc55020a88ba50",
  },
  {
    kind: "gemini",
    version: "0.15.1",
    sha256: "187fc8764578386893f3e41eca0ec0ab9e266f30b8098191575ef619142792fc",
  },
  {
    kind: "hermes",
    version: "0.15.1",
    sha256: "aa3785fa1817b7b07cbe0afd2e63007ac4c071c4346e10469c4d8ee74ee41e2d",
  },
];

/** Whether `contents` is the exact unedited file `version` wrote for `kind`. */
export function isUneditedOldAgentFile(kind: OldAgentFileKind, contents: string): boolean {
  const normalized = contents.replace(/^\uFEFF+/, "").replace(/\r\n?/g, "\n");
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return OLD_AGENT_FILE_DIGESTS.some((entry) => entry.kind === kind && entry.sha256 === digest);
}
