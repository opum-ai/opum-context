/** Matching-host package, launcher, smoke, and uninstall qualification. */

import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { disposeLadybugProjection } from "../../src/core/ladybug-lifecycle";
import { EXPECTED_LADYBUG_STORAGE_VERSION, EXPECTED_LADYBUG_VERSION } from "../../src/core/ladybug-native";
import {
  canonicalJson,
  digest,
  LADYBUG_CACHE_REL_ROOT,
  LADYBUG_CONTROL_FILENAME,
  readSourceInventory,
} from "../../src/core/ladybug-source";
import { verifyCurrentFolderConfiguration } from "./current-folder-configuration";
import { generateLadybugBenchmarkFixture, loadLadybugBenchmarkFixtureSpec } from "./fixture";
import {
  LADYBUG_NATIVE_PROBE_SCHEMA,
  NATIVE_IMPORT_COMPLETED_FILENAME,
  NATIVE_IMPORT_FAILED_FILENAME,
  NATIVE_IMPORT_STARTED_FILENAME,
} from "./native-probe";

export const LADYBUG_PACKAGE_QUALIFICATION_SCHEMA = "lore.ladybug-package-qualification/4";
const LADYBUG_VERSION = EXPECTED_LADYBUG_VERSION;
const REPOSITORY_ROOT = resolve(import.meta.dir, "..", "..");

/**
 * The six host distributions release.yml qualifies. DEC-240 (a5) item 4 reads them: an install on one host must
 * READ the other five optional platform packages from the registry and install none of them, and a report that
 * shows fewer than five reads measured a narrower install than the shipped one. Defined here rather than imported
 * from qualification-evidence.ts, which imports this module; test/ladybug-package-qualification.test.ts pins the
 * two lists equal as data.
 */
export const QUALIFICATION_DISTRIBUTIONS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;

export interface PackageQualificationInput {
  readonly mode: "qualification" | "smoke";
  readonly name: string;
  readonly target: string;
  readonly binary: string;
  readonly os: NodeJS.Platform;
  readonly cpu: string;
  readonly ladybugPackage: string | null;
  readonly ladybugIntegrity: string | null;
  readonly output: string;
}

export interface PackageCompileCommand {
  readonly executable: "bun";
  readonly args: readonly string[];
  readonly cwd: string;
}

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

type CommandRunner = (
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly timeoutMs?: number;
  },
) => Promise<CommandResult>;

interface SmokeCommandEvidence {
  readonly name: string;
  readonly stdoutSha256: string;
}

interface SmokeEvidence {
  readonly launcher: readonly SmokeCommandEvidence[];
  readonly standalone: readonly SmokeCommandEvidence[];
  readonly outputsStable: boolean;
}

interface NativeEvidence {
  readonly supportClaim: "native-index" | "reference-fallback-only";
  readonly probeMode: "indexed" | "import" | "unavailable";
  readonly probeOutcome: "pass" | "crash" | "unavailable";
  /**
   * The documented win32-x64 add-on load failure, recorded VERBATIM, or null everywhere else
   * (LCLI-657 / DEC-80). Non-null is valid only alongside `probeOutcome: "unavailable"` on
   * win32-x64, and the validator enforces both directions -- see
   * {@link windowsAddonLoadFailurePolicyHolds}.
   */
  readonly addonLoadFailureMessage: string | null;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly databaseCreated: boolean;
  readonly executableEvidence: boolean;
  readonly commandOutputsStable: boolean;
  readonly referenceFallbackDatabaseAbsent: boolean | null;
}

type NativeProbeProcessEvidence = Omit<NativeEvidence, "commandOutputsStable" | "referenceFallbackDatabaseAbsent">;

interface NativeProbeChildReport {
  readonly schema: typeof LADYBUG_NATIVE_PROBE_SCHEMA;
  readonly mode: "indexed" | "import";
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly bun: string;
  readonly ladybugVersion: string;
  readonly ladybugStorageVersion: string;
  readonly databaseCreated: boolean;
  readonly conceptCount: number | null;
  readonly taskCount: number | null;
  readonly authoredEdgeCount: number | null;
  readonly graphDigest: string | null;
}

/** DEC-240 (a5) item 4: a fixture dependency's postinstall, installed with no flag, was blocked and reported. */
export interface ScriptBlockingProof {
  readonly npm: string;
  readonly fixtureScriptRan: false;
  readonly reported: true;
}

/**
 * DEC-240 (a5) item 3: npm's effective script-approval config as this run read it back, verbatim rather than as a
 * verdict, so the report shows what was measured. `positiveControl` is the readback after the same npm is pointed
 * at a config that sets `allow-scripts=x`: it must come back `x`, which is what makes "undefined" from an empty
 * config mean "no entry" rather than "this npm does not read that key at all".
 */
export interface ScriptApprovalConfigEvidence {
  readonly allowScripts: string;
  readonly dangerouslyAllowAllScripts: string;
  readonly positiveControl: string;
}

/** DEC-240 (a5) item 4: what the global install did with the other platform packages in optionalDependencies. */
export interface OptionalPlatformPackageEvidence {
  /** Directory names under the global `@opum-ai/` scope after the install: exactly the root and its own platform. */
  readonly installed: readonly string[];
  /** Registry reads of any `@opum-ai/*` package during that install; none may be a tarball. */
  readonly registryReads: readonly {
    readonly status: number;
    readonly kind: "packument" | "tarball";
    readonly url: string;
  }[];
}

export interface PackageQualificationReport {
  readonly schema: typeof LADYBUG_PACKAGE_QUALIFICATION_SCHEMA;
  readonly mode: "qualification" | "smoke";
  readonly platform: {
    readonly distribution: string;
    readonly os: NodeJS.Platform;
    readonly cpu: string;
    readonly bun: string;
    readonly node: string;
    /** `npm --version` of the npm that ran every install here: DEC-240 (a5) requires major 12, exactly. */
    readonly npm: string;
  };
  readonly repository: { readonly commit: string | null };
  readonly ladybug: {
    readonly core: string;
    readonly optionalPackage: string | null;
    readonly lockIntegrity: string | null;
    readonly addonSha256: string | null;
    readonly installedCoreAbsent: true;
    readonly embeddedNativeIndexVerified: boolean;
  };
  readonly package: {
    readonly root: string;
    readonly platform: string;
    readonly rootTarballSha256: string;
    readonly platformTarballSha256: string;
    readonly standaloneBinarySha256: string;
    readonly globalInstallScriptPolicyClean: true;
    readonly globalLauncherSmoke: true;
    readonly scriptBlockingProof: ScriptBlockingProof;
    readonly scriptApprovalConfig: ScriptApprovalConfigEvidence;
    readonly optionalPlatformPackages: OptionalPlatformPackageEvidence;
  };
  readonly smoke: SmokeEvidence;
  readonly native: NativeEvidence;
  readonly cleanup: {
    readonly launcherRemoved: boolean;
    readonly packagesRemoved: boolean;
    readonly addonRemoved: boolean;
    readonly installScratchRemoved: boolean;
    readonly isolatedGlobalClean: boolean;
    readonly repositoryCachePreservedByUninstall: boolean;
    readonly explicitCacheDisposalSucceeded: boolean;
    readonly repositorySourcesPreserved: boolean;
  };
}

export function parsePackageQualificationArgs(args: readonly string[]): PackageQualificationInput {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (key === undefined || value === undefined || !key.startsWith("--")) {
      throw new Error("package qualification arguments must be --name value pairs");
    }
    if (values.has(key)) throw new Error(`duplicate package qualification argument: ${key}`);
    values.set(key, value);
  }
  const required = (key: string): string => {
    const value = values.get(key);
    if (value === undefined || value.length === 0) throw new Error(`missing package qualification argument: ${key}`);
    return value;
  };
  const known = new Set([
    "--name",
    "--target",
    "--binary",
    "--os",
    "--cpu",
    "--ladybug-package",
    "--ladybug-integrity",
    "--output",
    "--runtime-mode",
  ]);
  for (const key of values.keys()) {
    if (!known.has(key)) throw new Error(`unknown package qualification argument: ${key}`);
  }
  const os = required("--os");
  if (!isNodePlatform(os)) throw new Error(`unsupported package qualification OS: ${os}`);
  const optionalNativeValue = (key: string): string | null => {
    if (!values.has(key)) throw new Error(`missing package qualification argument: ${key}`);
    return values.get(key) || null;
  };
  const ladybugPackage = optionalNativeValue("--ladybug-package");
  const ladybugIntegrity = optionalNativeValue("--ladybug-integrity");
  if ((ladybugPackage === null) !== (ladybugIntegrity === null)) {
    throw new Error("Ladybug package and integrity must either both be provided or both be unavailable");
  }
  if (ladybugIntegrity !== null && !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(ladybugIntegrity)) {
    throw new Error("Ladybug package integrity must be a sha512 SRI value");
  }
  return {
    mode: parseRuntimeMode(values.get("--runtime-mode")),
    name: required("--name"),
    target: required("--target"),
    binary: required("--binary"),
    os,
    cpu: required("--cpu"),
    ladybugPackage,
    ladybugIntegrity,
    output: resolve(required("--output")),
  };
}

export function assertPackageQualificationReport(value: unknown): asserts value is PackageQualificationReport {
  if (typeof value !== "object" || value === null) throw new Error("package qualification report must be an object");
  const report = value as Partial<PackageQualificationReport>;
  if (report.schema !== LADYBUG_PACKAGE_QUALIFICATION_SCHEMA) {
    throw new Error("package qualification report schema is unsupported");
  }
  if (report.mode !== "qualification" && report.mode !== "smoke") {
    throw new Error("package qualification report runtime mode is unsupported");
  }
  if (report.mode === "qualification" && report.platform?.bun !== "1.3.14") {
    throw new Error("package qualification report does not use the pinned Bun runtime");
  }
  // DEC-240 (a5): the npm that ran the flagless install is on the record and is major 12 EXACTLY, the run proved
  // it blocks and reports an unapproved fixture script, its effective config was read back with a live positive
  // control, and that install read the other five platform packuments without fetching a tarball.
  assertNpmMajor(report.platform?.npm ?? "");
  const proof = report.package?.scriptBlockingProof;
  if (proof?.npm !== report.platform?.npm || proof?.fixtureScriptRan !== false || proof?.reported !== true) {
    throw new Error("package qualification report carries no proof that npm blocked and reported an unapproved script");
  }
  const scriptApprovalConfig = report.package?.scriptApprovalConfig;
  if (scriptApprovalConfig === undefined) {
    throw new Error("package qualification report carries no script-approval config readback (DEC-240 a5)");
  }
  assertScriptApprovalConfigEmpty(scriptApprovalConfig.allowScripts, scriptApprovalConfig.dangerouslyAllowAllScripts);
  if (scriptApprovalConfig.positiveControl !== POSITIVE_CONTROL_ALLOW_SCRIPTS) {
    throw new Error(
      `the script-approval readback's positive control came back ${JSON.stringify(scriptApprovalConfig.positiveControl)}, not ${JSON.stringify(POSITIVE_CONTROL_ALLOW_SCRIPTS)}, so the readback cannot tell an unset key from an unread one (DEC-240 a5)`,
    );
  }
  assertOptionalPlatformPackages(report);
  if (!/^[0-9a-f]{40}$/.test(report.repository?.commit ?? "")) {
    throw new Error("package qualification report has no repository commit provenance");
  }
  if (
    report.smoke?.outputsStable !== true ||
    report.native?.commandOutputsStable !== true ||
    // LCLI-657 / DEC-80, and it is consulted for EVERY platform rather than inside the win32
    // arm. Inside that arm alone, a linux or darwin report could carry the recorded load failure
    // with nothing to refuse it -- while the predicate itself returns false for those platforms.
    // The doc claimed both directions and the call site delivered one; a peer review measured
    // the gap. A missing platform fails closed here too: "" is never "win32".
    !windowsAddonLoadFailurePolicyHolds({
      os: report.platform?.os ?? "",
      cpu: report.platform?.cpu ?? "",
      probeOutcome: report.native?.probeOutcome ?? "",
      addonLoadFailureMessage: report.native?.addonLoadFailureMessage ?? null,
    }) ||
    (report.platform?.os === "win32"
      ? report.native.supportClaim !== "reference-fallback-only" ||
        report.native.referenceFallbackDatabaseAbsent !== true ||
        report.native.databaseCreated
      : report.native.supportClaim !== "native-index" ||
        report.native.probeOutcome !== "pass" ||
        !report.native.databaseCreated ||
        !report.native.executableEvidence)
  ) {
    throw new Error("package qualification report does not carry the approved native platform verdict");
  }
  const unavailableAddonIsValid =
    report.platform?.os === "win32" &&
    report.platform.cpu === "arm64" &&
    report.ladybug?.optionalPackage === null &&
    report.ladybug.lockIntegrity === null &&
    report.ladybug.addonSha256 === null &&
    report.ladybug.installedCoreAbsent === true &&
    report.ladybug.embeddedNativeIndexVerified === false &&
    report.native?.probeMode === "unavailable" &&
    report.native.probeOutcome === "unavailable" &&
    report.native.exitCode === null;
  const installedAddonIsValid =
    !(report.platform?.os === "win32" && report.platform.cpu === "arm64") &&
    typeof report.ladybug?.optionalPackage === "string" &&
    typeof report.ladybug.lockIntegrity === "string" &&
    typeof report.ladybug.addonSha256 === "string" &&
    report.ladybug.installedCoreAbsent === true &&
    report.ladybug.embeddedNativeIndexVerified === (report.platform?.os !== "win32");
  if (
    report.cleanup === undefined ||
    Object.values(report.cleanup).some((passed) => passed !== true) ||
    report.ladybug?.core !== LADYBUG_VERSION ||
    report.package?.globalInstallScriptPolicyClean !== true ||
    report.package.globalLauncherSmoke !== true ||
    (!unavailableAddonIsValid && !installedAddonIsValid)
  ) {
    throw new Error("package qualification report is not a conclusive cleanup pass");
  }
}

/**
 * DEC-240 (a5) item 4, scored on the RECORD rather than on the run that wrote it: the install must have put
 * exactly the root and this host's platform package in the global scope, fetched no tarball from the registry,
 * and read the packument of every one of the other five platform packages. A report whose evidence names fewer
 * than five read a narrower install than the one the release ships.
 */
function assertOptionalPlatformPackages(report: Partial<PackageQualificationReport>): void {
  const distribution = report.platform?.distribution ?? "";
  const others = QUALIFICATION_DISTRIBUTIONS.filter((name) => name !== distribution);
  if (others.length !== QUALIFICATION_DISTRIBUTIONS.length - 1) {
    throw new Error(
      `the report names distribution ${JSON.stringify(distribution)}, which is not one of the six host distributions this report format qualifies`,
    );
  }
  const evidence = report.package?.optionalPlatformPackages;
  if (evidence === undefined || !Array.isArray(evidence.installed) || !Array.isArray(evidence.registryReads)) {
    throw new Error("package qualification report carries no global-install package evidence (DEC-240 a5)");
  }
  const expected = ["context", `context-${distribution}`].sort();
  const installed = [...evidence.installed].sort();
  if (installed.join(",") !== expected.join(",")) {
    throw new Error(
      `the report's global @opum-ai scope holds ${JSON.stringify(installed)}, expected exactly ${JSON.stringify(expected)}`,
    );
  }
  const tarballs = evidence.registryReads.filter((read) => read?.kind === "tarball");
  if (tarballs.length > 0) {
    throw new Error(
      `the reported global install fetched @opum-ai tarballs from the registry: ${tarballs.map((read) => read.url).join(", ")}`,
    );
  }
  const packuments = evidence.registryReads
    .filter((read) => read?.kind === "packument")
    .map((read) => String(read.url ?? ""));
  const missing = others.filter(
    (name) =>
      !packuments.some((url) => new RegExp(`@opum-ai(?:/|%2f)context-${name}(?:$|[^A-Za-z0-9-])`, "i").test(url)),
  );
  if (missing.length > 0) {
    throw new Error(
      `the reported global install read no packument for ${missing.join(", ")}, so it did not resolve every other platform package (DEC-240 a5)`,
    );
  }
}

async function qualify(input: PackageQualificationInput): Promise<PackageQualificationReport> {
  assertHost(input);
  const ladybug = assertFrozenLadybugInstall(input);
  const scratch = mkdtempSync(join(tmpdir(), `lore-ladybug-package-${input.name}-`));
  const artifactRoot = dirname(input.output);
  mkdirSync(artifactRoot, { recursive: true });
  // DEC-240 (a5) item 3: npm 12 blocks only scripts NOT covered by allowScripts, and a user or global npmrc
  // (or an npm_config_ variable) can carry such a list, which would approve a script with no report. Two DISTINCT
  // empty files, because npm refuses to load one path as both layers.
  const emptyUserConfig = join(scratch, "npm-user.npmrc");
  const emptyGlobalConfig = join(scratch, "npm-global.npmrc");
  writeFileSync(emptyUserConfig, "");
  writeFileSync(emptyGlobalConfig, "");
  const npmEnvironment = {
    ...withoutInheritedScriptApproval(withoutInstallSecrets(process.env)),
    npm_config_userconfig: emptyUserConfig,
    npm_config_globalconfig: emptyGlobalConfig,
    npm_config_audit: "false",
    npm_config_cache: join(scratch, "npm-cache"),
    npm_config_fund: "false",
    npm_config_prefix: join(scratch, "npm-global"),
  };
  const npm = resolveQualificationNpm(process.env);
  const node = requireExecutable("node");
  const rootPackage = readJson(join(REPOSITORY_ROOT, "package.json"));
  const expectedVersion = stringField(rootPackage, "version", "root package");
  const platformPackageName = `@opum-ai/context-${input.name}`;
  const installRoot = join(scratch, "install");
  const fixtureRoot = join(scratch, "fixture");
  const rootStage = join(scratch, "root-package");
  const platformStage = join(scratch, "platform-package");
  const standaloneRoot = join(scratch, "standalone");
  let report: PackageQualificationReport | undefined;

  try {
    progress("asserting isolated global prefix and staging packages");
    assertIsolatedGlobalClean(join(scratch, "npm-global"), input.os);
    stageRootPackage(rootStage, rootPackage);
    stagePlatformPackage(platformStage, input.name);
    const compiledPath = join(platformStage, "bin", input.binary);
    const compile = packageCompileCommand(REPOSITORY_ROOT, scratch, input.target, compiledPath);
    await run(compile.executable, compile.args, { cwd: compile.cwd });
    if (!existsSync(compiledPath) || statSync(compiledPath).size < 1_000_000) {
      throw new Error(`compiled ${input.name} binary is missing or suspiciously small`);
    }

    progress("packing root launcher and matching platform package");
    await run(npm, ["pack", "--pack-destination", artifactRoot, "."], { cwd: rootStage, env: npmEnvironment });
    await run(npm, ["pack", "--pack-destination", artifactRoot, "."], { cwd: platformStage, env: npmEnvironment });
    const rootTarball = join(artifactRoot, `opum-ai-context-${expectedVersion}.tgz`);
    const platformTarball = join(artifactRoot, `opum-ai-context-${input.name}-${expectedVersion}.tgz`);
    assertRegularFile(rootTarball, "root launcher tarball");
    assertRegularFile(platformTarball, "platform tarball");
    // The flagless helper refuses any tarball that is not a file under its own scratch root, so the two packed
    // artifacts are copied there first. artifacts/ keeps the originals because the job uploads them; the copies
    // are byte-for-byte, so the hashes recorded below describe what was installed as well as what was uploaded.
    const installTarballs = join(scratch, "tarballs");
    mkdirSync(installTarballs, { recursive: true });
    const installedRootTarball = join(installTarballs, basename(rootTarball));
    const installedPlatformTarball = join(installTarballs, basename(platformTarball));
    cpSync(rootTarball, installedRootTarball);
    cpSync(platformTarball, installedPlatformTarball);

    progress("gating npm, its script-approval config, and the blocking of unapproved scripts");
    // DEC-240 (a5) items 2-4, in this order, before the only flagless install: the npm is major 12 exactly, no
    // allow-scripts list reaches it, and a fixture dependency's postinstall is blocked and reported by THIS npm.
    const npmVersion = (await run(npm, ["--version"], { cwd: scratch, env: npmEnvironment })).stdout.trim();
    assertNpmMajor(npmVersion);
    assertNoInheritedScriptApproval(npmEnvironment);
    const allowScriptsReadback = (
      await run(npm, ["config", "get", "allow-scripts"], { cwd: scratch, env: npmEnvironment })
    ).stdout;
    const dangerouslyAllowAllReadback = (
      await run(npm, ["config", "get", "dangerously-allow-all-scripts"], { cwd: scratch, env: npmEnvironment })
    ).stdout;
    assertScriptApprovalConfigEmpty(allowScriptsReadback, dangerouslyAllowAllReadback);
    const scriptApprovalConfig: ScriptApprovalConfigEvidence = {
      allowScripts: allowScriptsReadback.trim(),
      dangerouslyAllowAllScripts: dangerouslyAllowAllReadback.trim(),
      positiveControl: await readBackScriptApprovalPositiveControl(npm, npmEnvironment, scratch),
    };
    const scriptBlockingProof = await proveUnapprovedScriptsBlocked(npm, npmEnvironment, scratch, npmVersion);

    progress("installing both tarballs into an isolated global npm prefix without script approval");
    const globalInstall = await flaglessGlobalInstall(npm, npmEnvironment, scratch, [
      installedRootTarball,
      installedPlatformTarball,
    ]);
    assertNoInstallScriptApproval(globalInstall);
    const globalRoot = globalPackageRoot(join(scratch, "npm-global"), input.os);
    const globalLauncher = join(globalRoot, "@opum-ai", "context", "bin", "opum-context.cjs");
    assertRegularFile(globalLauncher, "globally installed Lore launcher");
    const optionalPlatformPackages = optionalPlatformEvidence(globalRoot, platformPackageName, globalInstall);
    if (existsSync(join(globalRoot, "@ladybugdb", "core"))) {
      throw new Error("the global Lore install unexpectedly contains @ladybugdb/core");
    }
    const launcherRunner = input.os === "win32" ? runSynchronously : run;
    const globalVersionResult = await launcherRunner(node, [globalLauncher, "--version"], { cwd: scratch });
    const globalVersion = globalVersionResult.stdout.trim();
    if (globalVersion !== expectedVersion) {
      throw new Error(
        `globally installed Lore reported ${globalVersion || "no version"}, expected ${expectedVersion}\nstderr:\n${globalVersionResult.stderr}`,
      );
    }
    await run(npm, ["uninstall", "--global", "@opum-ai/context", platformPackageName], {
      cwd: scratch,
      env: npmEnvironment,
      timeoutMs: 300_000,
    });
    assertIsolatedGlobalClean(join(scratch, "npm-global"), input.os);

    mkdirSync(standaloneRoot, { recursive: true });
    const standaloneBinary = join(standaloneRoot, input.binary);
    renameSync(compiledPath, standaloneBinary);
    assertRegularFile(standaloneBinary, "relocated standalone binary");

    mkdirSync(installRoot, { recursive: true });
    progress("installing both tarballs into an isolated Node project");
    await run(npm, ["init", "-y"], { cwd: installRoot, env: npmEnvironment });
    await run(npm, ["install", "--ignore-scripts", rootTarball, platformTarball], {
      cwd: installRoot,
      env: npmEnvironment,
      timeoutMs: 600_000,
    });
    const installedRoot = installedPackagePath(installRoot, "@opum-ai/context");
    const installedPlatform = installedPackagePath(installRoot, platformPackageName);
    const launcher = join(installedRoot, "bin", "opum-context.cjs");
    assertRegularFile(launcher, "installed Node launcher");
    const installedProgram = join(installedPlatform, "bin", input.binary);
    assertRegularFile(installedProgram, "installed platform binary");
    const installedCore = join(installRoot, "node_modules", "@ladybugdb", "core");
    if (existsSync(installedCore)) {
      throw new Error("the installed Lore launcher unexpectedly contains the build-only @ladybugdb/core package");
    }

    const spec = loadLadybugBenchmarkFixtureSpec(
      join(REPOSITORY_ROOT, "benchmark", "ladybug", "fixtures", "v1", "small.json"),
    );
    generateLadybugBenchmarkFixture(spec, fixtureRoot);
    await initializeFixtureGitRepository(fixtureRoot);
    // The installed launcher must exercise the same protected-environment
    // boundary as a real repository: Bun must never try to load this file
    // before the Backlog shim receives its logical root through BACKLOG_CWD.
    const protectedEnvironmentSentinel = join(fixtureRoot, ".env");
    writeFileSync(protectedEnvironmentSentinel, "LORE_PACKAGE_QUALIFICATION_SENTINEL=protected\n", { mode: 0o600 });
    if (input.os !== "win32") chmodSync(protectedEnvironmentSentinel, 0o000);
    const smokeEnvironment = await createFixtureBacklogEnvironment(input, scratch);
    const sourceDigestBefore = sourceInventoryDigest(fixtureRoot);
    progress("probing the exact native boundary in a sacrificial child");
    const nativeProbe = await runNativeProbe(input, scratch);
    progress("smoking the installed Node launcher");
    const launcherSmoke = await smoke([node, launcher], fixtureRoot, expectedVersion, smokeEnvironment, launcherRunner);
    progress("smoking the relocated standalone Bun executable");
    const standaloneSmoke = await smoke([standaloneBinary], fixtureRoot, expectedVersion, smokeEnvironment);
    await verifyCurrentFolderConfiguration(installedProgram, launcher, scratch, input.target);

    const cacheRoot = join(fixtureRoot, LADYBUG_CACHE_REL_ROOT);
    const embeddedNativeIndexVerified =
      input.os !== "win32" && findFiles(cacheRoot, LADYBUG_CONTROL_FILENAME).length > 0;
    const commandOutputsStable = canonicalJson(launcherSmoke) === canonicalJson(standaloneSmoke);
    const referenceFallbackDatabaseAbsent = input.os === "win32" ? !existsSync(cacheRoot) : null;
    if (!commandOutputsStable) throw new Error("Node-launcher and standalone command outputs are not stable");
    if (input.os === "win32" && referenceFallbackDatabaseAbsent !== true) {
      throw new Error("Windows reference fallback unexpectedly created a Ladybug cache database");
    }
    if (input.os !== "win32" && !embeddedNativeIndexVerified) {
      const entries = existsSync(cacheRoot) ? readdirSync(cacheRoot).sort().join(",") : "<missing>";
      throw new Error(
        `the dependency-free installed launcher did not create an embedded Ladybug native index (cache: ${entries})`,
      );
    }
    mkdirSync(cacheRoot, { recursive: true });
    const cacheMarker = join(cacheRoot, "user-cache-marker");
    writeFileSync(cacheMarker, "repository-local user cache survives package uninstall\n");

    progress("uninstalling packages and auditing launcher, addon, cache, source, and global cleanup");
    await run(npm, ["uninstall", "@opum-ai/context", platformPackageName], {
      cwd: installRoot,
      env: npmEnvironment,
      timeoutMs: 300_000,
    });
    const launcherRemoved = launcherPaths(installRoot).every((path) => !existsSync(path));
    const packagesRemoved = !existsSync(installedRoot) && !existsSync(installedPlatform);
    const addonRemoved = findFiles(join(installRoot, "node_modules"), "lbugjs.node").length === 0;
    const repositoryCachePreservedByUninstall = existsSync(cacheMarker);
    const sourceDigestAfterUninstall = sourceInventoryDigest(fixtureRoot);
    const repositorySourcesPreserved = sourceDigestAfterUninstall === sourceDigestBefore;
    const explicitCacheDisposalSucceeded = disposeLadybugProjection(fixtureRoot) && readdirSync(cacheRoot).length === 0;
    if (!launcherRemoved || !packagesRemoved || !addonRemoved || !repositoryCachePreservedByUninstall) {
      throw new Error("package uninstall left launcher, package, addon, or cache-policy residue");
    }
    if (!explicitCacheDisposalSucceeded || !repositorySourcesPreserved) {
      throw new Error("explicit cache disposal or source-preservation assertion failed");
    }

    rmSync(installRoot, { recursive: true, force: true });
    const installScratchRemoved = !existsSync(installRoot);
    const isolatedGlobalClean = assertIsolatedGlobalClean(join(scratch, "npm-global"), input.os);
    report = {
      schema: LADYBUG_PACKAGE_QUALIFICATION_SCHEMA,
      mode: input.mode,
      platform: {
        distribution: input.name,
        os: process.platform,
        cpu: process.arch,
        bun: Bun.version,
        node: (await run(node, ["--version"], { cwd: scratch })).stdout.trim(),
        npm: npmVersion,
      },
      repository: { commit: repositoryCommit() },
      ladybug: {
        core: LADYBUG_VERSION,
        optionalPackage: input.ladybugPackage,
        lockIntegrity: input.ladybugIntegrity,
        addonSha256: ladybug.addonSha256,
        installedCoreAbsent: true,
        embeddedNativeIndexVerified,
      },
      package: {
        root: "@opum-ai/context",
        platform: platformPackageName,
        rootTarballSha256: sha256File(rootTarball),
        platformTarballSha256: sha256File(platformTarball),
        standaloneBinarySha256: sha256File(standaloneBinary),
        globalInstallScriptPolicyClean: true,
        globalLauncherSmoke: true,
        scriptBlockingProof,
        scriptApprovalConfig,
        optionalPlatformPackages,
      },
      smoke: { launcher: launcherSmoke, standalone: standaloneSmoke, outputsStable: commandOutputsStable },
      native: {
        ...nativeProbe,
        commandOutputsStable,
        referenceFallbackDatabaseAbsent,
      },
      cleanup: {
        launcherRemoved,
        packagesRemoved,
        addonRemoved,
        installScratchRemoved,
        isolatedGlobalClean,
        repositoryCachePreservedByUninstall,
        explicitCacheDisposalSucceeded,
        repositorySourcesPreserved,
      },
    };
    assertPackageQualificationReport(report);
    writeFileSync(input.output, `${canonicalJson(report)}\n`);
    return report;
  } finally {
    await removeQualificationScratch(scratch);
    if (report === undefined && existsSync(input.output)) rmSync(input.output, { force: true });
  }
}

function repositoryCommit(): string | null {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: REPOSITORY_ROOT,
    stdout: "pipe",
    stderr: "ignore",
  });
  return result.exitCode === 0 ? result.stdout.toString().trim() || null : null;
}

function assertHost(input: PackageQualificationInput): void {
  if (process.platform !== input.os || process.arch !== input.cpu) {
    throw new Error(
      `matching-host qualification expected ${input.os}-${input.cpu}, observed ${process.platform}-${process.arch}`,
    );
  }
  if (input.mode === "qualification" && Bun.version !== "1.3.14") {
    throw new Error(`matching-host qualification requires Bun 1.3.14, observed ${Bun.version}`);
  }
  if (input.name !== `${input.os}-${input.cpu}`) {
    throw new Error(`distribution ${input.name} does not match host ${input.os}-${input.cpu}`);
  }
  if (input.binary !== (input.os === "win32" ? "opum-context.exe" : "opum-context")) {
    throw new Error(`distribution ${input.name} declares the wrong binary filename`);
  }
  const expectedLadybugPackage = `@ladybugdb/core-${input.os}-${input.cpu}`;
  if (input.os === "win32" && input.cpu === "arm64") {
    if (input.ladybugPackage !== null || input.ladybugIntegrity !== null) {
      throw new Error("Windows ARM64 must declare the unavailable Ladybug native addon explicitly");
    }
  } else if (input.ladybugPackage !== expectedLadybugPackage || input.ladybugIntegrity === null) {
    throw new Error(`expected Ladybug optional package ${expectedLadybugPackage}, received ${input.ladybugPackage}`);
  }
}

function assertFrozenLadybugInstall(input: PackageQualificationInput): { addonSha256: string | null } {
  const coreRoot = join(REPOSITORY_ROOT, "node_modules", "@ladybugdb", "core");
  const corePackage = readJson(join(coreRoot, "package.json"));
  if (stringField(corePackage, "version", "Ladybug core") !== LADYBUG_VERSION) {
    throw new Error(`@ladybugdb/core must be exactly ${LADYBUG_VERSION}`);
  }
  if (input.ladybugPackage === null || input.ladybugIntegrity === null) {
    const unavailablePackage = `@ladybugdb/core-${input.os}-${input.cpu}`;
    const coreOptional = corePackage.optionalDependencies;
    if (
      typeof coreOptional !== "object" ||
      coreOptional === null ||
      (coreOptional as Record<string, unknown>)[unavailablePackage] !== undefined
    ) {
      throw new Error("Ladybug core unexpectedly declares a Windows ARM64 optional package");
    }
    const lockDeclaresUnavailablePackage = readFileSync(join(REPOSITORY_ROOT, "bun.lock"), "utf8")
      .split("\n")
      .some((line) => line.trimStart().startsWith(`"${unavailablePackage}":`));
    if (lockDeclaresUnavailablePackage || existsSync(join(coreRoot, "lbugjs.node"))) {
      throw new Error("the frozen Windows ARM64 install unexpectedly contains a Ladybug native addon");
    }
    return { addonSha256: null };
  }
  const platformPackagePath = resolveInstalledOptionalPackageJson(
    REPOSITORY_ROOT,
    coreRoot,
    input.ladybugPackage,
    LADYBUG_VERSION,
  );
  const platformRoot = dirname(platformPackagePath);
  const platformPackage = readJson(platformPackagePath);
  if (stringField(platformPackage, "name", "Ladybug platform package") !== input.ladybugPackage) {
    throw new Error("the installed Ladybug optional package does not match the host matrix");
  }
  if (stringField(platformPackage, "version", "Ladybug platform package") !== LADYBUG_VERSION) {
    throw new Error(`Ladybug optional package must be exactly ${LADYBUG_VERSION}`);
  }
  assertStringArray(platformPackage.os, [input.os], "Ladybug package os metadata");
  assertStringArray(platformPackage.cpu, [input.cpu], "Ladybug package cpu metadata");
  const coreOptional = corePackage.optionalDependencies;
  if (
    typeof coreOptional !== "object" ||
    coreOptional === null ||
    (coreOptional as Record<string, unknown>)[input.ladybugPackage] !== LADYBUG_VERSION
  ) {
    throw new Error("Ladybug core does not pin the matching optional package exactly");
  }
  const lockLine = readFileSync(join(REPOSITORY_ROOT, "bun.lock"), "utf8")
    .split("\n")
    .find((line) => line.trimStart().startsWith(`"${input.ladybugPackage}":`));
  if (
    lockLine === undefined ||
    !lockLine.includes(`${input.ladybugPackage}@${LADYBUG_VERSION}`) ||
    !lockLine.includes(input.ladybugIntegrity)
  ) {
    throw new Error("the frozen lockfile does not carry the approved Ladybug optional-package integrity");
  }
  const coreAddon = join(coreRoot, "lbugjs.node");
  const platformAddon = join(platformRoot, "lbugjs.node");
  assertRegularFile(coreAddon, "Ladybug core copied addon");
  assertRegularFile(platformAddon, "Ladybug platform addon");
  const coreHash = sha256File(coreAddon);
  if (coreHash !== sha256File(platformAddon)) {
    throw new Error("Ladybug core lbugjs.node is not the byte-identical matching-host addon copy");
  }
  return { addonSha256: coreHash };
}

/**
 * The path npm installs a package name at inside a project's node_modules
 * (`@opum-ai/context-linux-x64` -> `<projectRoot>/node_modules/@opum-ai/context-linux-x64`).
 * Deriving it from the package name keeps layout assertions tied to what npm was actually given
 * (OCTX-912: the platform install path was once spelled `opum-context-<name>` here while npm
 * installed `@opum-ai/context-<name>`).
 */
export function installedPackagePath(projectRoot: string, packageName: string): string {
  return join(projectRoot, "node_modules", ...packageName.split("/"));
}

/** Resolve either a hoisted optional package or Bun's isolated package-store layout. */
export function resolveInstalledOptionalPackageJson(
  repositoryRoot: string,
  coreRoot: string,
  packageName: string,
  version: string,
): string {
  try {
    return createRequire(join(coreRoot, "package.json")).resolve(`${packageName}/package.json`);
  } catch {
    // Bun 1.2's isolated linker can install the optional package in .bun without
    // exposing it through Node resolution from the parent package.
  }
  const packageSegments = packageName.split("/");
  const candidates = [
    join(repositoryRoot, "node_modules", ...packageSegments, "package.json"),
    join(
      repositoryRoot,
      "node_modules",
      ".bun",
      `${packageName.replace("/", "+")}@${version}`,
      "node_modules",
      ...packageSegments,
      "package.json",
    ),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`cannot locate installed optional package ${packageName}@${version}`);
}

/** Build from same-drive scratch while resolving imports from the absolute compiled entrypoint. */
export function packageCompileCommand(
  repositoryRoot: string,
  scratchRoot: string,
  target: string,
  output: string,
): PackageCompileCommand {
  return {
    executable: "bun",
    args: [
      join(repositoryRoot, "benchmark", "ladybug", "package-build.ts"),
      `--target=${target}`,
      `--outfile=${output}`,
      `--entrypoint=${join(repositoryRoot, "src", "compiled.ts")}`,
    ],
    // Bun 1.2 extracts a downloaded target runtime relative to cwd before moving
    // it into the user cache. GitHub's Windows checkout and cache use different
    // drives, so keep extraction beside this same-drive temporary output.
    cwd: scratchRoot,
  };
}

function stageRootPackage(root: string, sourcePackage: Record<string, unknown>): void {
  mkdirSync(root, { recursive: true });
  cpSync(join(REPOSITORY_ROOT, "bin"), join(root, "bin"), { recursive: true });
  cpSync(join(REPOSITORY_ROOT, "README.md"), join(root, "README.md"));
  cpSync(join(REPOSITORY_ROOT, "LICENSE"), join(root, "LICENSE"));
  const packageCopy = structuredClone(sourcePackage);
  packageCopy.bin = { "opum-context": "bin/opum-context.cjs" };
  writeFileSync(join(root, "package.json"), `${JSON.stringify(packageCopy, null, 2)}\n`);
}

function stagePlatformPackage(root: string, name: string): void {
  mkdirSync(join(root, "bin"), { recursive: true });
  cpSync(join(REPOSITORY_ROOT, "npm", name, "package.json"), join(root, "package.json"));
}

async function runNativeProbe(input: PackageQualificationInput, scratch: string): Promise<NativeProbeProcessEvidence> {
  if (input.ladybugPackage === null) {
    return {
      supportClaim: "reference-fallback-only",
      probeMode: "unavailable",
      probeOutcome: "unavailable",
      addonLoadFailureMessage: null,
      exitCode: null,
      signal: null,
      stdoutSha256: digest(""),
      stderrSha256: digest("LadybugDB does not publish a Windows ARM64 native addon"),
      databaseCreated: false,
      executableEvidence: false,
    };
  }
  const probeMode = input.os === "win32" ? "import" : "indexed";
  const probeRoot = join(scratch, "native-probe");
  const databasePath = join(probeRoot, "native-probe.lbdb");
  // Keep any host crash dump inside the already-contained disposable tree,
  // never in the checkout that launched the sacrificial process.
  mkdirSync(probeRoot, { recursive: true });
  const child = Bun.spawn(
    [
      process.execPath,
      join(REPOSITORY_ROOT, "benchmark", "ladybug", "native-probe.ts"),
      "--mode",
      probeMode,
      "--root",
      probeRoot,
    ],
    { cwd: probeRoot, stdout: "pipe", stderr: "pipe" },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 180_000);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  const signal = child.signalCode;
  const stdoutSha256 = digest(stdout);
  const stderrSha256 = digest(stderr);
  const importStarted = existsSync(join(probeRoot, NATIVE_IMPORT_STARTED_FILENAME));
  const importCompleted = existsSync(join(probeRoot, NATIVE_IMPORT_COMPLETED_FILENAME));
  const importFailed = existsSync(join(probeRoot, NATIVE_IMPORT_FAILED_FILENAME));
  if (timedOut) throw new Error("sacrificial Ladybug native probe timed out after 180000ms");

  if (input.os === "win32") {
    if (existsSync(databasePath)) throw new Error("Windows import-only native probe created a database");
    const outcome = classifyWindowsProbeOutcome(
      {
        exitCode,
        signal,
        importStarted,
        importCompleted,
        importFailed,
        stdoutSha256,
        stderrSha256,
        stderr,
      },
      { os: input.os, cpu: input.cpu },
    );
    if (outcome.kind === "refused") throw new Error(outcome.message);
    if (outcome.kind === "clean-import") {
      if (!importStarted || !importCompleted) throw new Error("Windows native import markers are incomplete");
      const report = parseNativeProbeReport(stdout);
      assertNativeProbeReport(report, input, "import");
      if (report.databaseCreated) throw new Error("Windows import-only native probe reported database creation");
      return {
        supportClaim: "reference-fallback-only",
        probeMode,
        probeOutcome: "pass",
        addonLoadFailureMessage: null,
        exitCode,
        signal,
        stdoutSha256,
        stderrSha256,
        databaseCreated: false,
        executableEvidence: false,
      };
    }
    // The only two arms left are the proven abrupt stop and the recorded win32-x64 load failure
    // (DEC-80). They differ in exactly two fields, so they share a return rather than diverging
    // in a copy that could drift.
    const loadFailure = outcome.kind === "addon-load-unavailable";
    return {
      supportClaim: "reference-fallback-only",
      probeMode,
      probeOutcome: loadFailure ? "unavailable" : "crash",
      addonLoadFailureMessage: loadFailure ? outcome.message : null,
      exitCode,
      signal,
      stdoutSha256,
      stderrSha256,
      databaseCreated: false,
      executableEvidence: false,
    };
  }

  if (exitCode !== 0 || signal !== null) {
    throw new Error(nativeIndexingProbeRefusalMessage({ exitCode, signal, stdoutSha256, stderrSha256, stderr }));
  }
  const report = parseNativeProbeReport(stdout);
  assertNativeProbeReport(report, input, "indexed");
  if (!report.databaseCreated || !existsSync(databasePath)) {
    throw new Error("native indexing probe did not create its isolated database");
  }
  if (
    report.conceptCount !== 64 ||
    report.taskCount !== 128 ||
    report.authoredEdgeCount !== 512 ||
    report.graphDigest === null
  ) {
    throw new Error("native indexing probe did not verify the complete small fixture");
  }
  return {
    supportClaim: "native-index",
    probeMode,
    probeOutcome: "pass",
    addonLoadFailureMessage: null,
    exitCode,
    signal,
    stdoutSha256,
    stderrSha256,
    databaseCreated: true,
    executableEvidence: true,
  };
}

function parseNativeProbeReport(stdout: string): NativeProbeChildReport {
  const value: unknown = JSON.parse(stdout);
  if (typeof value !== "object" || value === null) throw new Error("native probe stdout is not a JSON object");
  return value as NativeProbeChildReport;
}

function assertNativeProbeReport(
  report: NativeProbeChildReport,
  input: PackageQualificationInput,
  mode: "indexed" | "import",
): void {
  if (
    report.schema !== LADYBUG_NATIVE_PROBE_SCHEMA ||
    report.mode !== mode ||
    report.platform !== input.os ||
    report.arch !== input.cpu ||
    report.bun !== Bun.version ||
    report.ladybugVersion !== LADYBUG_VERSION ||
    report.ladybugStorageVersion !== EXPECTED_LADYBUG_STORAGE_VERSION
  ) {
    throw new Error("native probe report does not match the active host and Ladybug contract");
  }
}

export function isKnownNativeCrash(exitCode: number, signal: NodeJS.Signals | null): boolean {
  if (signal === "SIGSEGV" || signal === "SIGABRT") return true;
  return [11, 134, 139, -1_073_741_819, 3_221_225_477].includes(exitCode);
}

export function isProvenAbruptWindowsImportCrash(evidence: {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly importStarted: boolean;
  readonly importCompleted: boolean;
  readonly importFailed: boolean;
}): boolean {
  return (
    (evidence.exitCode !== 0 || evidence.signal !== null) &&
    evidence.importStarted &&
    !evidence.importCompleted &&
    !evidence.importFailed
  );
}

/** How much of a probe child's captured stream a failure message carries (LCLI-657). */
export const NATIVE_PROBE_OUTPUT_EXCERPT_LIMIT = 4_000;

/**
 * A bounded excerpt of a probe child's captured stream, for a failure MESSAGE rather than a
 * report field.
 *
 * BOTH ends are kept, deliberately -- but not for the reason an earlier revision of this
 * comment gave. A caught JavaScript rejection is written message-first and then its stack
 * deepest-frame-first, so the HEAD carries the error itself and the TAIL carries the outermost
 * callers; the captured win32-x64 stack runs `at dlopen` first and the entry module last. An
 * excerpt of one end alone can therefore drop whichever of the two answers the question.
 * Before LCLI-657 these messages carried only digests, so a deterministic failure could not be
 * diagnosed from the log, the jobs API or the artifact -- the JSON report is written after the
 * throw -- and a green re-run would have hidden it. The digest stays the identity of the
 * bytes; the excerpt is what makes them readable.
 *
 * Counts are UTF-16 code units (`String.prototype.length`), not bytes, and a cut may land
 * between a surrogate pair; `JSON.stringify` at the call site escapes a lone half rather than
 * emitting something that breaks the log line. Limits below 2 keep a head-only slice instead
 * of degenerating: `slice(-0)` is `slice(0)`, which would return the WHOLE string while the
 * message claimed to have elided.
 */
export function boundedNativeProbeOutput(value: string, limit = NATIVE_PROBE_OUTPUT_EXCERPT_LIMIT): string {
  // Normalise FIRST: a fractional, negative or NaN limit must not reach the slicing, because
  // `slice(-NaN)` is `slice(0)` -- which returns the whole value while the message claims to
  // have elided. A non-finite limit falls back to the default rather than to nothing.
  const whole = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : NATIVE_PROBE_OUTPUT_EXCERPT_LIMIT;
  if (value.length <= whole) return value;
  const half = Math.floor(whole / 2);
  if (half < 1) return `${value.slice(0, whole)}...[${value.length - whole} UTF-16 code units elided]`;
  const kept = half * 2;
  return `${value.slice(0, half)}...[${value.length - kept} UTF-16 code units elided]...${value.slice(-half)}`;
}

/**
 * The refusal text for a Windows probe outcome that is neither a clean import nor a proven
 * abrupt native stop (LCLI-657).
 *
 * Extracted as a VALUE rather than left inline so its content is testable without spawning a
 * child, which is what the first revision of this change got wrong: it asserted this text in
 * the source file, and that stayed green while the refusal lost the very property it was
 * meant to pin (a peer review reproduced that with two mutants -- the fragment parked in the
 * sibling refusal, and the excerpt parked in a comment).
 */
export function windowsNativeProbeRefusalMessage(evidence: {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly importStarted: boolean;
  readonly importCompleted: boolean;
  readonly importFailed: boolean;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly stderr: string;
}): string {
  const markers = `markers={started:${evidence.importStarted}, completed:${evidence.importCompleted}, failed:${evidence.importFailed}}`;
  return `Windows native probe failed without a proven abrupt native stop (exit=${evidence.exitCode}, signal=${evidence.signal ?? "none"}, ${markers}, stdout=${evidence.stdoutSha256}, stderr=${evidence.stderrSha256}, stderrExcerpt=${JSON.stringify(boundedNativeProbeOutput(evidence.stderr))})`;
}

/**
 * The refusal text for a non-Windows probe whose child did not exit cleanly (LCLI-657).
 *
 * A VALUE for the same reason as its Windows sibling above: an assertion written against the
 * runner's source cannot tell a refusal that carries the child's words from one that dropped
 * them, and the sibling branch had no control at all once the Windows assertions were scoped.
 */
export function nativeIndexingProbeRefusalMessage(evidence: {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly stderr: string;
}): string {
  return `native indexing probe failed (exit=${evidence.exitCode}, signal=${evidence.signal ?? "none"}, stdout=${evidence.stdoutSha256}, stderr=${evidence.stderrSha256}, stderrExcerpt=${JSON.stringify(boundedNativeProbeOutput(evidence.stderr))})`;
}

/**
 * What the sacrificial Windows probe's captured outcome MEANS, as a decision rather than as an
 * inline `if` inside a function that spawns a child -- so the transition the refusal guards,
 * and the message it produces, are both exercised by a test (LCLI-657).
 *
 * It is deliberately not a guard on its behalf: handed evidence that is not a refusal, it says
 * so, and rendering the refusal message for such evidence is the caller's error to make. The
 * refusal string itself is unguarded for the same reason -- `isProvenAbruptWindowsImportCrash`
 * is the guard, and it is called here.
 */
/**
 * The one native load failure lore accepts as a Windows outcome (LCLI-657 / DEC-80, operator
 * choice A). Bun 1.4.2 cannot load the Ladybug add-on on win32-x64 -- the DLL's initialization
 * routine fails -- through both `require` and a direct `process.dlopen`, while the same add-on
 * bytes load cleanly under 1.3.14 on the same runner image. Windows is reference-fallback-only
 * by construction, so the probe's subject is a capability the product does not use there; the
 * carve-out records the failure rather than inferring anything from it.
 *
 * Deliberately the WHOLE message, matched against the child's own first stderr line. A shorter
 * substring would accept a different failure that happened to mention LoadLibrary, and any
 * future change to Bun's wording stops matching -- which fails CLOSED, back to a red leg
 * somebody must look at.
 */
export const WINDOWS_ADDON_LOAD_FAILURE_MESSAGE =
  "LoadLibrary failed: A dynamic link library (DLL) initialization routine failed.";

/** The child writes `${error.stack ?? error.message}`, so its error line carries this prefix. */
function isExactWindowsAddonLoadFailure(stderr: string): boolean {
  const [firstLine = ""] = stderr.split("\n");
  return firstLine.replace(/\r$/, "") === `Error: ${WINDOWS_ADDON_LOAD_FAILURE_MESSAGE}`;
}

export type WindowsProbeOutcome =
  | { readonly kind: "clean-import" }
  | { readonly kind: "proven-abrupt-stop" }
  | { readonly kind: "addon-load-unavailable"; readonly message: string }
  | { readonly kind: "refused"; readonly message: string };

export function classifyWindowsProbeOutcome(
  evidence: {
    readonly exitCode: number;
    readonly signal: NodeJS.Signals | null;
    readonly importStarted: boolean;
    readonly importCompleted: boolean;
    readonly importFailed: boolean;
    readonly stdoutSha256: string;
    readonly stderrSha256: string;
    readonly stderr: string;
  },
  platform: { readonly os: NodeJS.Platform; readonly cpu: string },
): WindowsProbeOutcome {
  // TOTAL over the outcomes the Windows policy has: it names which arm applies and does nothing
  // else -- each arm's own work stays with the caller. An earlier form of this function handled
  // only the two non-clean arms, which made a clean import classify as a REFUSAL; the test caught
  // it, and a function whose contract depends on a check performed somewhere else is the footgun
  // the extraction was meant to remove.
  if (evidence.exitCode === 0 && evidence.signal === null) return { kind: "clean-import" };
  if (isProvenAbruptWindowsImportCrash(evidence)) return { kind: "proven-abrupt-stop" };
  // The DEC-80 carve-out, and it is deliberately the LAST arm before refusal: it can only be
  // reached by an outcome that is neither a clean import nor a proven abrupt stop -- so a
  // success can never be reported as a load failure, which is one of the shapes the ruling
  // requires to be refused.
  //
  // The marker set is pinned too, and that is not decoration. "Exactly one shape" has to mean
  // the catch handler's signature -- the import STARTED, did NOT complete, and its failure WAS
  // recorded -- because without it an `importCompleted: true` outcome (an import that SUCCEEDED)
  // would classify as a load failure. A peer review measured that family before this line was
  // tightened: completed=true and started=false both reached the carve-out.
  //
  // The EXIT CODE and SIGNAL are deliberately NOT part of the boundary, which is a reading of
  // the ruling rather than an oversight: DEC-80 keys the acceptance on the message ("accept
  // `unavailable` when stderr carries the exact add-on load-failure message"). What the markers
  // add is proof that the child's catch handler ran at all -- which is what keeps a successful
  // import, or a failure before the import, from being reported as this.
  if (
    platform.os === "win32" &&
    platform.cpu === "x64" &&
    evidence.importStarted &&
    !evidence.importCompleted &&
    evidence.importFailed &&
    isExactWindowsAddonLoadFailure(evidence.stderr)
  ) {
    return { kind: "addon-load-unavailable", message: WINDOWS_ADDON_LOAD_FAILURE_MESSAGE };
  }
  return { kind: "refused", message: windowsNativeProbeRefusalMessage(evidence) };
}

/**
 * The DEC-80 carve-out stated from the REPORT's side, and TOTAL in both directions: a recorded
 * load failure is valid if and only if it is the documented message on a win32-x64
 * `unavailable` verdict.
 *
 * Exported so the validator and its test speak the same sentence. It refuses, by construction:
 * a DIFFERENT message; a DIFFERENT platform (win32-arm64's own `unavailable` verdict carries no
 * message, and must not); a message recorded beside any non-`unavailable` verdict -- the
 * "success where unavailable is expected" shape; and an `unavailable` verdict on win32-x64 with
 * NO message, which would claim the carve-out without recording why, exactly what the ruling
 * says must be recorded.
 */
export function windowsAddonLoadFailurePolicyHolds(evidence: {
  // `string`, not `NodeJS.Platform`: the validator calls this for every report, including one
  // whose platform is missing entirely, and an absent platform must fail closed rather than
  // need a cast. It only ever compares against the literal "win32".
  readonly os: string;
  readonly cpu: string;
  readonly probeOutcome: string;
  readonly addonLoadFailureMessage: string | null;
}): boolean {
  const claimsUnavailable =
    evidence.os === "win32" && evidence.cpu === "x64" && evidence.probeOutcome === "unavailable";
  if (evidence.addonLoadFailureMessage === null) return !claimsUnavailable;
  return claimsUnavailable && evidence.addonLoadFailureMessage === WINDOWS_ADDON_LOAD_FAILURE_MESSAGE;
}

async function smoke(
  command: readonly string[],
  fixtureRoot: string,
  expectedVersion: string,
  environment: Record<string, string | undefined>,
  runner: CommandRunner = run,
): Promise<SmokeCommandEvidence[]> {
  const evidence: SmokeCommandEvidence[] = [];
  const execute = (args: readonly string[]) =>
    runner(command[0] as string, args, { cwd: fixtureRoot, env: environment });
  const versionResult = await execute([...command.slice(1), "--version"]);
  const version = versionResult.stdout.trim();
  if (version !== expectedVersion)
    throw new Error(`packaged Lore version ${version} does not match ${expectedVersion}`);
  evidence.push({ name: "version", stdoutSha256: digest(versionResult.stdout) });
  const helpResult = await execute([...command.slice(1), "--help"]);
  const help = helpResult.stdout;
  if (!help.includes("graph") || !help.includes("query") || !help.includes("context")) {
    throw new Error("packaged Lore help is missing retrieval commands");
  }
  evidence.push({ name: "help", stdoutSha256: digest(helpResult.stdout) });
  const commands = [
    { name: "graph", args: ["--json", "graph", "index", "--depth", "1"], kind: "graph.export" },
    { name: "query", args: ["--json", "query", "constellation-common", "--limit", "2"], kind: "query.results" },
    {
      name: "context",
      args: ["--json", "pack", "index", "--max-tokens", "512", "--depth", "1"],
      kind: "context.export",
    },
  ];
  for (const item of commands) {
    const result = await execute([...command.slice(1), ...item.args]);
    const value: unknown = JSON.parse(result.stdout);
    if (
      typeof value !== "object" ||
      value === null ||
      (value as { schemaVersion?: unknown }).schemaVersion !== 1 ||
      (value as { kind?: unknown }).kind !== item.kind
    ) {
      throw new Error(`packaged Lore ${item.name} did not emit the expected JSON contract`);
    }
    evidence.push({ name: item.name, stdoutSha256: digest(result.stdout) });
  }
  return evidence;
}

async function createFixtureBacklogEnvironment(
  input: PackageQualificationInput,
  scratch: string,
): Promise<Record<string, string | undefined>> {
  const binRoot = join(scratch, "fixture-bin");
  mkdirSync(binRoot, { recursive: true });
  const executable = join(binRoot, input.os === "win32" ? "backlog.exe" : "backlog");
  await run(
    "bun",
    ["build", "--compile", `--outfile=${executable}`, join(REPOSITORY_ROOT, "benchmark", "ladybug", "backlog-shim.ts")],
    { cwd: REPOSITORY_ROOT },
  );
  if (!existsSync(executable) || statSync(executable).size < 1_000_000) {
    throw new Error("fixture Backlog shim is missing or suspiciously small");
  }
  return {
    ...process.env,
    PATH: [binRoot, process.env.PATH].filter((value): value is string => value !== undefined).join(delimiter),
    // Both names: until the OPUM_CONTEXT_ reader lands on dev (OCTX-828) a tree's binary reads only the
    // legacy name, and the switch must not silently go unset (DEC-317 Q5, honoured to 2027-04-01).
    OPUM_CONTEXT_INTERNAL_PACKAGE_QUALIFICATION: input.os === "win32" ? undefined : "require-indexed",
    LORE_INTERNAL_PACKAGE_QUALIFICATION: input.os === "win32" ? undefined : "require-indexed",
  };
}

async function initializeFixtureGitRepository(root: string): Promise<void> {
  const git = requireExecutable("git");
  await run(git, ["init", "--quiet"], { cwd: root });
  await run(git, ["add", "--all"], { cwd: root });
  await run(
    git,
    [
      "-c",
      "user.name=Lore Package Qualification",
      "-c",
      "user.email=lore-package-qualification@example.invalid",
      "commit",
      "--quiet",
      "--message=fixture",
    ],
    { cwd: root },
  );
}

async function run(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly timeoutMs?: number;
  },
): Promise<CommandResult> {
  const child = Bun.spawn([executable, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeoutMs = options.timeoutMs ?? 120_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  clearTimeout(timer);
  if (exitCode !== 0) {
    throw new Error(
      `${basename(executable)} ${args.join(" ")} ${timedOut ? `timed out after ${timeoutMs}ms` : `failed with exit ${exitCode}`}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return { stdout, stderr };
}

/**
 * Bun's asynchronous Windows pipe capture can report an empty stream for a Node
 * launcher that relays a short-lived compiled Bun child's output. Bun's synchronous
 * capture owns the outer pipes for the complete process tree and is independently
 * exercised with the real compiled Lore binary in the Windows CI suite.
 */
async function runSynchronously(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly timeoutMs?: number;
  },
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const result = Bun.spawnSync([executable, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const stdout = result.stdout.toString("utf8");
  const stderr = result.stderr.toString("utf8");
  if (result.exitCode !== 0) {
    throw new Error(
      `${basename(executable)} ${args.join(" ")} failed with exit ${result.exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return { stdout, stderr };
}

/**
 * DEC-240 (a5): which npm runs every install. The release workflow pins npm 12 and names that exact executable
 * in LORE_QUALIFICATION_NPM, because Bun's own PATH walk found Node's bundled npm 11 on the Windows hosts. In CI
 * there is NO fallback to that walk: an unset or missing path fails by name, so the 11.19.0 read cannot recur
 * silently. Local runs (CI unset) keep the PATH walk, and the `npm --version` gate judges whichever is used.
 */
export function resolveQualificationNpm(env: Record<string, string | undefined>): string {
  const named = env.LORE_QUALIFICATION_NPM;
  if (named) {
    if (!existsSync(named)) throw new Error(`LORE_QUALIFICATION_NPM names ${named}, which does not exist`);
    return named;
  }
  if (env.CI) {
    throw new Error(
      "LORE_QUALIFICATION_NPM is unset in CI: the pinned npm 12 must be named, never found on PATH (DEC-240 a5)",
    );
  }
  return requireExecutable("npm");
}

function requireExecutable(name: string): string {
  const path = Bun.which(name);
  if (path === null) throw new Error(`matching-host qualification requires ${name} on PATH`);
  return path;
}

function progress(message: string): void {
  process.stderr.write(`[ladybug-package] ${message}\n`);
}

function sourceInventoryDigest(root: string): string {
  return digest(canonicalJson(readSourceInventory(root)));
}

function launcherPaths(installRoot: string): string[] {
  const bin = join(installRoot, "node_modules", ".bin");
  return [join(bin, "opum-context"), join(bin, "opum-context.cmd"), join(bin, "opum-context.ps1")];
}

function findFiles(root: string, filename: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, filename));
    if (entry.isFile() && entry.name === filename) found.push(path);
  }
  return found;
}

export interface ScratchRemovalOptions {
  readonly remove?: (root: string) => void;
  readonly delay?: (milliseconds: number) => Promise<void>;
}

export async function removeQualificationScratch(root: string, options: ScratchRemovalOptions = {}): Promise<void> {
  const expectedPrefix = "lore-ladybug-package-";
  if (dirname(root) !== tmpdir() || !basename(root).startsWith(expectedPrefix)) {
    throw new Error(`refusing to remove an unexpected package-qualification scratch path: ${root}`);
  }
  makeTreeWritable(root);
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const delay = options.delay ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  for (let attempt = 0; ; attempt++) {
    try {
      remove(root);
      return;
    } catch (error: unknown) {
      if (!isRetryableRemovalError(error) || attempt >= 10) throw error;
      // Bun 1.2.23 does not honor Node's rmSync maxRetries option. Preserve the
      // documented bounded linear-backoff behavior explicitly for transient
      // Windows handles retained after the sacrificial native process exits.
      await delay(250 * (attempt + 1));
    }
  }
}

function isRetryableRemovalError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return ["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(String(error.code));
}

function makeTreeWritable(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(path, 0o700);
    for (const entry of readdirSync(path)) makeTreeWritable(join(path, entry));
    return;
  }
  chmodSync(path, 0o600);
}

function globalPackageRoot(prefix: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules");
}

/** DEC-240 (a4) condition 2: tokens that must never be in the env of the flagless global install. */
export const INSTALL_SECRET_ENV_NAMES = ["GITHUB_TOKEN", "GH_TOKEN", "NODE_AUTH_TOKEN", "NPM_TOKEN"] as const;

export function withoutInstallSecrets(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of INSTALL_SECRET_ENV_NAMES) delete out[name];
  return out;
}

/** Presence, not value: a token set to the empty string is still a token variable in the install's env. */
export function assertNoInstallSecrets(env: Record<string, string | undefined>): void {
  const present = INSTALL_SECRET_ENV_NAMES.filter((name) => Object.hasOwn(env, name));
  if (present.length > 0) {
    throw new Error(`the global npm install env must carry no token (DEC-240 a4); found ${present.join(", ")}`);
  }
}

export const REQUIRED_NPM_MAJOR = 12;

/**
 * DEC-240 (a5) item 2: fail by name on any npm that is not MAJOR 12. Not "12 or later": the decision qualified
 * npm 12, whose behaviour was measured, so a later major is a new ruling and red here until one is recorded. The
 * version must be one whole X.Y.Z: a prefix match would accept whatever a wrapper appended to it.
 */
export function assertNpmMajor(version: string): void {
  const text = version.trim();
  if (!/^\d+\.\d+\.\d+$/.test(text))
    throw new Error(`npm --version printed ${JSON.stringify(version)}, which is not a version`);
  if (Number(text.split(".")[0]) !== REQUIRED_NPM_MAJOR) {
    throw new Error(
      `npm ${text} is not major ${REQUIRED_NPM_MAJOR}: the flagless global install is qualified on npm ${REQUIRED_NPM_MAJOR} exactly, whose blocking and reporting of unapproved install scripts was measured (DEC-240 a5); any other major needs its own ruling`,
    );
  }
}

/** Every npm_config_ spelling that could approve an install script: allow-scripts and the allow-all switch. */
const SCRIPT_APPROVAL_ENV = /^npm_config_(?:allow[-_]scripts|dangerously[-_]allow[-_]all[-_]scripts)/i;

export function withoutInheritedScriptApproval(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of Object.keys(out)) if (SCRIPT_APPROVAL_ENV.test(name)) delete out[name];
  return out;
}

export function assertNoInheritedScriptApproval(env: Record<string, string | undefined>): void {
  const present = Object.keys(env).filter((name) => SCRIPT_APPROVAL_ENV.test(name));
  if (present.length > 0) {
    throw new Error(
      `the global npm install env must carry no script approval (DEC-240 a5); found ${present.join(", ")}`,
    );
  }
}

/** The value the readback's positive control sets; the only readback that proves the gate can see a set key. */
export const POSITIVE_CONTROL_ALLOW_SCRIPTS = "x";

/**
 * DEC-240 (a5) item 3's positive control. `assertScriptApprovalConfigEmpty` accepts "undefined", which is what npm
 * prints for a key with no entry -- and also what it prints for a key it cannot read at all. Pointing the SAME npm
 * at a userconfig that sets allow-scripts=x separates the two: unless the readback is x, the empty readback proves
 * nothing about this npm. The control gets its own file, so the empty user config is never written to.
 */
export async function readBackScriptApprovalPositiveControl(
  npm: string,
  env: Record<string, string | undefined>,
  scratch: string,
): Promise<string> {
  const controlConfig = join(scratch, "npm-allow-scripts-control.npmrc");
  writeFileSync(controlConfig, `allow-scripts=${POSITIVE_CONTROL_ALLOW_SCRIPTS}\n`);
  const readback = (
    await run(npm, ["config", "get", "allow-scripts"], {
      cwd: scratch,
      env: { ...env, npm_config_userconfig: controlConfig },
    })
  ).stdout.trim();
  if (readback !== POSITIVE_CONTROL_ALLOW_SCRIPTS) {
    throw new Error(
      `npm read allow-scripts back as ${JSON.stringify(readback)} from a config that sets it to ${JSON.stringify(POSITIVE_CONTROL_ALLOW_SCRIPTS)}, so the empty-config readback cannot tell an unset key from an unread one (DEC-240 a5)`,
    );
  }
  return readback;
}

/** The EFFECTIVE config, read back from npm: no allow-scripts entry and the allow-all switch off. */
export function assertScriptApprovalConfigEmpty(allowScripts: string, dangerouslyAllowAll: string): void {
  const allow = allowScripts.trim();
  if (!["", "null", "undefined", "[]", '[""]'].includes(allow)) {
    throw new Error(
      `npm's effective allow-scripts is ${JSON.stringify(allow)}, so a script could run unreported (DEC-240 a5)`,
    );
  }
  if (dangerouslyAllowAll.trim() !== "false") {
    throw new Error(
      `npm's effective dangerously-allow-all-scripts is ${JSON.stringify(dangerouslyAllowAll.trim())}, not false (DEC-240 a5)`,
    );
  }
}

/**
 * DEC-240 (a4) is the ONE ruled exception to "npm install carries --ignore-scripts", and this is its ONE call
 * site: the qualification's own global install, and the (a5) fixture install that proves it blocks. It installs
 * only locally built tarballs, by path, into a scratch prefix, with no token in its env (asserted here, before
 * the install). assertNoInstallScriptApproval keeps it safe where npm blocks and reports unapproved scripts
 * rather than running them: the (a5) gates guarantee that npm is major 12 exactly. If release hosts ever run an
 * npm that runs unapproved dependency scripts by default, the exception lapses and goes back to opum-doc.
 * test/ci-hardening.test.ts keys this call as the single exception.
 *
 * The helper itself holds the line rather than trusting its callers: every spec must be an absolute path to an
 * existing non-empty .tgz that resolves inside `root`, the caller may add only the two variables
 * FLAGLESS_INSTALL_EXTRA_ENV names, and the effective script-approval config is read back through the MERGED env
 * before npm runs. A third caller that hands it a registry spec, a path outside its root, or a config that
 * approves scripts therefore fails here, wherever it lives.
 */
export async function flaglessGlobalInstall(
  npm: string,
  env: Record<string, string | undefined>,
  root: string,
  tarballs: readonly string[],
  extraEnv: Record<string, string> = {},
): Promise<CommandResult> {
  // The helper is not a general installer. Its caller may add ONLY these two variables, compared case-insensitively
  // because npm's env keys are; anything else -- a userconfig, a globalconfig, another registry, a script approval
  // under a spelling the scrubbers do not enumerate -- is refused before npm starts.
  for (const name of Object.keys(extraEnv)) {
    if (!FLAGLESS_INSTALL_EXTRA_ENV.includes(name.toLowerCase() as (typeof FLAGLESS_INSTALL_EXTRA_ENV)[number])) {
      throw new Error(
        `the flagless global install may be handed only ${FLAGLESS_INSTALL_EXTRA_ENV.join(" and ")} by its caller (DEC-240 a4); got ${name}`,
      );
    }
  }
  const installTarballs = tarballs.map((tarball) => assertTarballUnderRoot(root, tarball));
  const installEnv = { ...env, ...extraEnv, npm_config_loglevel: "http" };
  assertNoInstallSecrets(installEnv);
  assertNoInheritedScriptApproval(installEnv);
  // The MERGED env is what npm reads, so the effective config is read back through it here as well, where a caller
  // cannot route around it. Scrubbers catch the spellings they enumerate; this catches any config a caller supplies.
  const allowScripts = (await run(npm, ["config", "get", "allow-scripts"], { cwd: root, env: installEnv })).stdout;
  const dangerouslyAllowAll = (
    await run(npm, ["config", "get", "dangerously-allow-all-scripts"], { cwd: root, env: installEnv })
  ).stdout;
  assertScriptApprovalConfigEmpty(allowScripts, dangerouslyAllowAll);
  return run(npm, ["install", "--global", ...installTarballs], { cwd: root, env: installEnv, timeoutMs: 600_000 });
}

/** The only keys a caller may add to the flagless install's env: the proof's sentinel path, and npm's prefix. */
const FLAGLESS_INSTALL_EXTRA_ENV = ["lore_script_proof_sentinel", "npm_config_prefix"] as const;

/**
 * DEC-240 (a4): the flagless install may name only a LOCAL tarball, by absolute path, that really is a non-empty
 * regular file ending .tgz under the run's own scratch root. A registry spec, a relative path, a directory, an
 * empty file, and a symlink resolving out of the root are each refused by name before npm is started. Real paths
 * are compared, not the strings a caller passed, so neither `..` nor a link can walk out of the root.
 */
function assertTarballUnderRoot(root: string, tarball: string): string {
  if (!isAbsolute(tarball)) {
    throw new Error(
      `the flagless global install takes only a local .tgz by absolute path (DEC-240 a4); ${JSON.stringify(tarball)} is a registry spec or a relative path`,
    );
  }
  if (!existsSync(root) || !existsSync(tarball)) {
    throw new Error(
      `the flagless global install requires an existing tarball under ${root}; ${tarball} does not exist`,
    );
  }
  const base = realpathSync(resolve(root));
  const resolved = realpathSync(resolve(tarball));
  if (!resolved.startsWith(`${base}${sep}`)) {
    throw new Error(
      `the flagless global install takes only a tarball under the scratch root ${base} (DEC-240 a4); ${resolved} is outside it`,
    );
  }
  if (!resolved.endsWith(".tgz")) {
    throw new Error(`the flagless global install takes only a .tgz (DEC-240 a4); ${resolved} is not one`);
  }
  if (!statSync(resolved).isFile() || statSync(resolved).size === 0) {
    throw new Error(
      `the flagless global install requires a non-empty regular file (DEC-240 a4); ${resolved} is not one`,
    );
  }
  // The path is handed to npm as the caller wrote it; only the CONTAINMENT test above uses real paths, so a
  // platform whose tmpdir is itself a symlink (macOS /var -> /private/var) installs from the path it was given.
  return resolve(tarball);
}

/**
 * DEC-240 (a5) item 4, measured by the run itself on the host that will qualify: a fixture dependency whose
 * postinstall writes a sentinel is installed with no flag. It must NOT run, and assertNoInstallScriptApproval
 * must fail on npm's report of it. The npm version rides along in the proof.
 */
export async function proveUnapprovedScriptsBlocked(
  npm: string,
  env: Record<string, string | undefined>,
  scratch: string,
  npmVersion: string,
): Promise<ScriptBlockingProof> {
  const root = join(scratch, "script-proof");
  const dep = join(root, "dep");
  const out = join(root, "out");
  const sentinel = join(root, "sentinel");
  mkdirSync(dep, { recursive: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(dep, "package.json"),
    JSON.stringify({
      name: "lore-script-proof-dep",
      version: "1.0.0",
      scripts: { postinstall: "node -e \"require('fs').writeFileSync(process.env.LORE_SCRIPT_PROOF_SENTINEL,'ran')\"" },
    }),
  );
  await run(npm, ["pack", "--pack-destination", out, "."], { cwd: dep, env });
  const tarball = join(out, "lore-script-proof-dep-1.0.0.tgz");
  assertRegularFile(tarball, "script-proof fixture tarball");
  const result = await flaglessGlobalInstall(npm, env, root, [tarball], {
    LORE_SCRIPT_PROOF_SENTINEL: sentinel,
    npm_config_prefix: join(root, "prefix"),
  });
  if (existsSync(sentinel)) {
    throw new Error(
      `npm ${npmVersion} RAN an unapproved dependency postinstall during a flagless install (DEC-240 a5)`,
    );
  }
  let reported = false;
  try {
    assertNoInstallScriptApproval(result);
  } catch {
    reported = true;
  }
  if (!reported) {
    throw new Error(
      `npm ${npmVersion} neither ran nor reported the fixture postinstall, so the install-script check measures nothing here:\n${result.stdout}\n${result.stderr}`,
    );
  }
  return { npm: npmVersion, fixtureScriptRan: false, reported: true };
}

const REGISTRY_READ = /npm http fetch (?:GET|HEAD) (\d{3}) (https?:\/\/\S+)/g;

/**
 * DEC-240 (a5) item 4: the root's other five optionalDependencies must be only READ from the registry, never
 * installed. Reads are parsed from the `--loglevel http` output; the installed scope must hold exactly the root
 * and this platform; and no `@opum-ai/*` tarball may have come from the registry (both were passed by path).
 */
export function optionalPlatformEvidence(
  globalRoot: string,
  platformPackageName: string,
  result: CommandResult,
): OptionalPlatformPackageEvidence {
  const scope = join(globalRoot, "@opum-ai");
  const installed = existsSync(scope) ? readdirSync(scope).sort() : [];
  const expected = ["context", platformPackageName.replace("@opum-ai/", "")].sort();
  if (installed.join(",") !== expected.join(",")) {
    throw new Error(
      `the global @opum-ai scope holds ${JSON.stringify(installed)}, expected exactly ${JSON.stringify(expected)}`,
    );
  }
  const fetchLines = [...`${result.stdout}\n${result.stderr}`.matchAll(REGISTRY_READ)];
  // The parse is the measurement. Zero lines means the install's http log reached this function in no shape the
  // parser recognizes -- a loglevel change, a renamed format -- and every statement below would be vacuous while
  // reading exactly like a clean install. Fail, and say which log produced nothing.
  if (fetchLines.length === 0) {
    throw new Error(
      `the global install's http log carried no fetch line, so the registry-read evidence measures nothing (DEC-240 a5):\n${result.stdout}\n${result.stderr}`,
    );
  }
  const registryReads = fetchLines
    .map((match) => ({ status: Number(match[1]), url: match[2] ?? "" }))
    .filter((read) => /@opum-ai(?:\/|%2f)/i.test(read.url))
    .map((read) => ({ ...read, kind: read.url.endsWith(".tgz") ? ("tarball" as const) : ("packument" as const) }));
  const tarballs = registryReads.filter((read) => read.kind === "tarball");
  if (tarballs.length > 0) {
    throw new Error(
      `the global install fetched @opum-ai tarballs from the registry: ${tarballs.map((t) => t.url).join(", ")}`,
    );
  }
  return { installed, registryReads };
}

function assertNoInstallScriptApproval(result: CommandResult): void {
  const output = `${result.stdout}\n${result.stderr}`;
  if (
    /allow-scripts|allowScripts|install-scripts|unapproved install script|blocked.*install script|install scripts blocked|@ladybugdb\/core/iu.test(
      output,
    )
  ) {
    throw new Error(`global npm install requested lifecycle-script approval:\n${output}`);
  }
}

function assertIsolatedGlobalClean(root: string, platform: NodeJS.Platform): true {
  if (existsSync(root) && findFiles(root, "lbugjs.node").length > 0) {
    throw new Error("isolated npm global prefix contains a Ladybug addon");
  }
  const packageRoot = globalPackageRoot(root, platform);
  for (const fragment of ["@opum-ai/context", "@ladybugdb/core"]) {
    if (existsSync(join(packageRoot, ...fragment.split("/")))) {
      throw new Error(`isolated npm global prefix contains ${fragment}`);
    }
  }
  for (const path of [
    join(root, "bin", "opum-context"),
    join(root, "opum-context.cmd"),
    join(root, "opum-context.ps1"),
  ]) {
    if (existsSync(path)) throw new Error(`isolated npm global prefix contains a Lore launcher: ${path}`);
  }
  return true;
}

function assertRegularFile(path: string, label: string): void {
  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) {
    throw new Error(`${label} is missing or empty: ${path}`);
  }
}

function sha256File(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function readJson(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`expected JSON object: ${path}`);
  return value as Record<string, unknown>;
}

function stringField(value: Record<string, unknown>, field: string, label: string): string {
  const fieldValue = value[field];
  if (typeof fieldValue !== "string" || fieldValue.length === 0) throw new Error(`${label} ${field} must be a string`);
  return fieldValue;
}

function assertStringArray(value: unknown, expected: readonly string[], label: string): void {
  if (!Array.isArray(value) || canonicalJson(value) !== canonicalJson(expected)) {
    throw new Error(`${label} must be ${canonicalJson(expected)}`);
  }
}

function isNodePlatform(value: string): value is NodeJS.Platform {
  return ["darwin", "linux", "win32"].includes(value);
}

function parseRuntimeMode(value: string | undefined): "qualification" | "smoke" {
  if (value === undefined || value === "qualification") return "qualification";
  if (value === "smoke") return "smoke";
  throw new Error(`unsupported package qualification runtime mode: ${value}`);
}

async function main(): Promise<void> {
  const input = parsePackageQualificationArgs(process.argv.slice(2));
  const report = await qualify(input);
  process.stdout.write(
    `qualified ${report.package.root} + ${report.package.platform} on ${report.platform.os}-${report.platform.cpu}\n`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
}
