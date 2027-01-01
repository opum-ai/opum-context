/**
 * adapters/tracker-environment.ts — what `lore init` can learn about each tracker backend BEFORE it
 * asks the operator to choose one (LCLI-358.3).
 *
 * The wizard used to ask which tracker to use while knowing nothing about the environment, then
 * never check the answer was usable: a repository could be pinned to Quest with no `quest` binary
 * installed and no Quest workspace, and nothing said so until the first tracker command failed.
 * This module answers the two questions that make the choice informed — is the backend's CLI
 * installed, and is this repository already set up for it — for every backend at once, so the
 * question can be asked with that state in view.
 *
 * **Detection here is deliberately cheap and local.** `installed` is a PATH lookup and `initialized`
 * is a single marker file; neither spawns the backend. The authoritative readiness check is still
 * the adapter's own `probe()`, which `commands/init.ts` runs against the selected backend — this is
 * what lets the wizard render a summary for three backends without paying three subprocess spawns
 * for choices the operator will not make.
 *
 * **This module detects; it never installs** (ADR-0024, DEC-57). The two facts above are the
 * operator's to establish with their own package manager and the tracker's own init command; what
 * lore hands them is {@link installCommandFor}'s text, which nothing in lore ever executes. The
 * install seam that used to live here (`installTrackerPackage`) was this repository's only
 * global-install site and is retired — see the ADR's "Consequences" for why the machine-mutating
 * behavior itself, not the Windows red it caused, was the thing to remove.
 *
 * Jira's `initialized` is deliberately `undefined` rather than `false`. Its readiness is
 * credential-profile state that `jira-cli` owns and that has no repository-local marker at all, so
 * reporting `false` would assert something this module cannot know. `adapters/jira-onboarding.ts`
 * answers it by asking jira-cli directly (LCLI-358.4) — but that costs a subprocess, so it runs
 * only for a jira selection the operator actually made, never for all three backends up front.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TrackerBackend } from "../config";
import { resolveTrackerBinary, TRACKER_BINARY_NAMES, TRACKER_INSTALL_REMEDY } from "./quest";
import {
  hasFile,
  type QuestDataDirectoryKind,
  questWorkspaceMarker,
  resolveQuestDataDirectory,
} from "./quest-data-directory";
import { findProgram } from "./start-program";

/** What is known about one backend's CLI and this repository's setup for it. */
export interface TrackerEnvironmentEntry {
  readonly backend: Exclude<TrackerBackend, "none">;
  /**
   * The executable name to report: the first of {@link binaries} found on PATH, else the MODULE
   * (`opum-tasks`), which is what the remedy installs (F1) — so a "not installed" message names
   * the thing the user is being told to install, not the alias ADR 8 retires.
   */
  readonly binary: string;
  /** Every executable name this backend is looked for under, in order. */
  readonly binaries: readonly string[];
  /**
   * The npm package that provides {@link binary}, used verbatim in install commands and hints.
   * Empty for the retiring jira backend, because no package is recommended anymore; an empty value
   * means there is nothing to install.
   */
  readonly package: string;
  /** Whether any of {@link binaries} is on PATH. */
  readonly installed: boolean;
  /**
   * Whether this repository is already set up for the backend. `undefined` means "not knowable from
   * the repository" — the jira case, whose readiness lives in jira-cli's own credential profiles.
   */
  readonly initialized: boolean | undefined;
  /**
   * The repository-local file {@link initialized} is read from, or `undefined` when the backend has
   * none. Carried so a stop can NAME the missing marker (`.opum/tasks/workspace.toml`) rather than
   * describe it, the same way {@link binary} and {@link package} are carried for the remedy text.
   */
  readonly marker: string | undefined;
  /**
   * For the quest backend only, the data-directory classification {@link marker} came from
   * ({@link QuestDataDirectoryKind}). Carried so a readiness remedy can tell a legacy `.quest/`
   * with no `workspace.toml` from a fresh workspace: under Tasks 1.0.0 `init` on a legacy tree
   * writes `.opum/tasks/` and turns it into "both", where every write is refused, so the remedy is
   * `migrate` (DEC-317 (a14), mirroring opum-tasks OTSK-661). `undefined` for every other backend.
   */
  readonly dataDirectoryKind?: QuestDataDirectoryKind;
}

/** One entry per backend `lore init` can offer, in the order the wizard presents them. */
export type TrackerEnvironment = readonly TrackerEnvironmentEntry[];

/**
 * The backend → binary/package/marker table. The single place these facts are written down.
 *
 * The tracker row carries BOTH names, in the order the adapter spawns them (DEC-305 (a3)(iii)):
 * `opum-tasks` is the Opum Tasks module, `quest` the alias that serves the alias window. `binary`
 * is the name a caller acts on: the first present, and `opum-tasks` when neither is (F1) — the
 * module, matching the remedy, not the alias.
 */
const BACKENDS = [
  {
    backend: "quest",
    binary: "opum-tasks",
    binaries: TRACKER_BINARY_NAMES,
    package: "@opum-ai/tasks",
    marker: ".opum/tasks/workspace.toml",
  },
  // A bare `backlog/` directory is NOT a project (LCLI-358.5): `backlog init` writes `config.yml`
  // inside it, and any repository may happen to have a directory by that name.
  { backend: "backlog", binary: "backlog", binaries: ["backlog"], package: "backlog.md", marker: "backlog/config.yml" },
  { backend: "jira", binary: "jira", binaries: ["jira"], package: "", marker: undefined },
] as const;

/**
 * Detect every backend's CLI and repository state for `root`. Never throws, never spawns a backend.
 *
 * `which` is injectable for the same reason the adapter's is: the presence order must be testable
 * on every platform, and a Windows `.cmd` stub cannot shadow a real `.exe`.
 */
export function detectTrackerEnvironment(
  root: string,
  which: (name: string) => string | null = (name) => findProgram(name),
): TrackerEnvironment {
  return BACKENDS.map((entry) => {
    const resolved = resolveTrackerBinary(which, entry.binaries);
    // The quest backend moved its data directory (OTSK-600 / DEC-305 (11) / DEC-317), so its
    // readiness marker follows the ACTIVE directory, exactly as the adapter's workspace gate
    // classifies. Every other backend keeps its single fixed marker.
    let marker: string | undefined;
    let initialized: boolean | undefined;
    let dataDirectoryKind: QuestDataDirectoryKind | undefined;
    if (entry.backend === "quest") {
      // N1 (OCTX-899): detection promises never to throw. A stat error other than "not there"
      // (EACCES, EIO) is not readiness and is not knowable from the repository, so the entry
      // reports `initialized: undefined` and names no marker rather than letting a raw Node
      // error escape into `lore init`'s environment summary.
      try {
        dataDirectoryKind = resolveQuestDataDirectory(root);
        marker = questWorkspaceMarker(dataDirectoryKind);
        // `hasFile`, not `existsSync`: an EACCES on the marker is not "not initialized" (review
        // (a), OCTX-899); it is caught below and reported as not knowable.
        initialized = hasFile(join(root, marker));
      } catch {
        marker = undefined;
        initialized = undefined;
      }
    } else {
      marker = entry.marker;
      initialized = marker === undefined ? undefined : existsSync(join(root, marker));
    }
    return {
      backend: entry.backend,
      binary: resolved ?? entry.binary,
      binaries: entry.binaries,
      package: entry.package,
      installed: resolved !== undefined,
      initialized,
      marker,
      ...(dataDirectoryKind === undefined ? {} : { dataDirectoryKind }),
    };
  });
}

/** The entry for one backend, or `undefined` for `none` (which has no CLI to detect). */
export function trackerEntry(
  environment: TrackerEnvironment,
  backend: TrackerBackend,
): TrackerEnvironmentEntry | undefined {
  return environment.find((entry) => entry.backend === backend);
}

/**
 * The exact command an operator can run, themselves, to install one backend's CLI. **Text only:
 * nothing in lore runs it** (ADR-0024).
 *
 * Quest's remedy is ADR 4's published path — Core, then `opum add tasks` — with the direct module
 * install as its PINNED fallback (F1; LCLI-650's pair lock, DEC-31): the fallback names lore's own
 * exact version because a bare `@opum-ai/tasks` resolves to `latest` and can install a Tasks the
 * very next command refuses. Backlog keeps its own package name unpinned, because only Context and
 * Tasks share a version; Backlog's requirement is the `1.49.0` FLOOR its adapter enforces.
 */
export function installCommandFor(entry: TrackerEnvironmentEntry): string {
  if (entry.backend === "quest") return TRACKER_INSTALL_REMEDY;
  if (entry.package === "") {
    throw new Error(`no install command is defined for the ${entry.backend} backend`);
  }
  return `npm install -g ${entry.package}`;
}

/*
 * There is deliberately no installer here any more (ADR-0024). `installTrackerPackage` — the
 * `npm install -g <package>` this module used to shell on the operator's behalf — was removed with
 * the whole install arm: `lore init` detects, offers, and instructs, and never installs. What
 * survives is the TEXT (`installCommandFor` above), which a stop hands the operator to run
 * themselves, exactly where `lore init` used to run it for them. If an install path is ever
 * re-added, it belongs behind ADR-0024's own principle rather than back in this module.
 */
