/**
 * OCTX-994: a project can set a minimum version for writing, and a settings file that can't be
 * read never stops more than 1.0.1 stopped. Everything runs through the command line.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { advisoryDir, advisoryLockPath, resolveGitCommonDir } from "../src/core/advisory-lock";
import { COMMAND_CLASSES } from "../src/core/legacy-write-guard";
import { buildManifest } from "../src/core/manifest";
import { compareVersions } from "../src/core/minimum-version";
import { VERSION } from "../src/meta";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const FILE = ".opum/context/config.toml";
const OLD_FILE = ".lore/config.toml";
const HIGHER = "99.0.0";
const NO_TRACKER = '[tracker]\nbackend = "none"\n';
const PAGE = "---\ntype: Reference\ntitle: Rules\nsummary: Rules.\n---\n# Rules\n";
const SECRET = "made-up-token-994-not-a-real-key";
const onWindows = process.platform === "win32";

const setting = (value: string) => `${NO_TRACKER}\n[format]\nminimum = ${value}\n`;
const tooOld = (minimum: string, file = FILE) =>
  `this project needs Opum Context ${minimum} or newer to write, and this is ${VERSION} ([format] minimum in ${file})`;
const unread = (file = FILE) => `the minimum version for writing can't be read ([format] minimum in ${file}).`;
const unopenedLine = `warning: ${FILE} could not be opened, so its settings, and a minimum version if there is one, were not read.\n`;

function put(root: string, rel: string, contents: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), contents);
}

function withProject(body: (root: string) => void, folder = ".opum/context"): void {
  const root = mkdtempSync(join(tmpdir(), "octx994-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    put(root, `${folder}/config.toml`, NO_TRACKER);
    put(root, "docs/reference/rules.md", PAGE);
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

interface Result {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

function cli(root: string, ...argv: string[]): Result {
  const done = Bun.spawnSync([process.execPath, CLI, ...argv], {
    cwd: root,
    env: { ...process.env, OPUM_CONTEXT_AGENT_PLUGINS: "off" },
  });
  // A host without the index engine's libraries says so on every `query`; that line is not ours.
  const stderr = done.stderr.toString().replace(/^warning: .*using the in-memory reference backend\n/gmu, "");
  return { exit: done.exitCode, stdout: done.stdout.toString(), stderr };
}

/** Every file below `root` with its bytes, Git's own folder left out. */
function files(root: string, rel = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
    // A read may build the index cache.
    if (path === ".git" || entry.name === "cache") continue;
    if (entry.isDirectory()) Object.assign(found, { [`${path}/`]: "" }, files(root, path));
    else found[path] = readFileSync(join(root, path), "base64");
  }
  return found;
}

/** The whole refusal of a write under `--json`: one object, nothing after it, nothing written. */
function refused(root: string, argv: readonly string[], minimum: string | null = HIGHER, file = FILE): void {
  const command = argv.join(" ");
  const before = files(root);
  const result = cli(root, ...argv, "--json");
  expect({ command, exit: result.exit, stdout: result.stdout }).toEqual({ command, exit: 6, stdout: "" });
  expect({ command, lines: result.stderr.trimEnd().split("\n").length }).toEqual({ command, lines: 1 });
  const error = JSON.parse(result.stderr);
  expect({ command, type: error.error_type, input: error.input }).toEqual({
    command,
    type: "drift",
    input: { reason: "minimum_version", file, minimum, version: VERSION },
  });
  if (minimum === null) {
    expect(error.message).toStartWith(unread(file));
    expect(error.hint).toBe("correct or remove the setting, then retry; reading still works");
  } else {
    expect(error.message).toBe(tooOld(minimum, file));
    expect(error.hint).toBe("update with `npm install -g @opum-ai/context@latest`; reading still works");
  }
  expect({ command, files: files(root) }).toEqual({ command, files: before });
}

const NEW = ["new", "reference", "Another page"] as const;

/** Arguments that reach the write guard of every command the program classifies as a writer. */
const WRITES: Readonly<Record<string, readonly (readonly string[])[]>> = {
  new: [NEW],
  replace: [["replace", "Rules", "Laws"]],
  rename: [["rename", "reference/rules", "reference/laws"]],
  supersede: [["supersede", "reference/rules", "reference/laws"]],
  link: [["link", "reference/rules", "T-1"]],
  unlink: [["unlink", "reference/rules", "T-1"]],
  sync: [["sync"]],
  schema: [["schema", "export"]],
  scaffold: [["scaffold", "mkdocs"]],
  snapshot: [
    ["snapshot", "retain", "kept"],
    ["snapshot", "delete", "kept"],
  ],
};

/** The writers outside that table, which make their own call. */
const OWN_CALL: readonly (readonly string[])[] = [
  ["init"],
  ["init", "--agents"],
  ["migrate"],
  ["backlog", "adopt", "apply", "--manifest", "m.json", "--approval-digest", "d"],
  ["backlog", "adopt", "rollback", "--migration", "m"],
];

test("every writing command of the program is refused and writes nothing", () => {
  const manifest = buildManifest(false).commands.map((command) => command.name);
  const of = (kind: string) => manifest.filter((name) => COMMAND_CLASSES[name]?.class === kind).sort();
  expect(of("write")).toEqual(Object.keys(WRITES).sort());
  expect(of("write").length).toBeGreaterThanOrEqual(10);
  // `agents` and `cache` write generated files only and stay allowed.
  expect(of("exempt")).toEqual(["agents", "backlog", "cache", "init", "migrate"]);

  withProject((root) => {
    put(root, FILE, setting(`"${HIGHER}"`));
    for (const argv of [...Object.values(WRITES).flat(), ...OWN_CALL.filter(([name]) => name !== "migrate")]) {
      refused(root, argv);
    }
    for (const argv of [["agents"], ["cache", "clear", "."]]) {
      const result = cli(root, ...argv);
      expect({ argv, exit: result.exit, stderr: result.stderr }).toEqual({ argv, exit: 0, stderr: "" });
    }
  });
}, 120_000);

test("versions are compared in semver order", () => {
  expect(compareVersions("1.3.0-rc.1", "1.3.0")).toBe(-1);
  expect(compareVersions("1.3.0+build.7", "1.3.0")).toBe(0);
  expect(compareVersions("1.3.0-rc.9", "1.3.0-rc.10")).toBe(-1);
  expect(compareVersions("1.3.0-alpha", "1.3.0-alpha.1")).toBe(-1);
  expect(compareVersions("1.10.0", "1.9.0")).toBe(1);
  withProject((root) => {
    for (const allowed of [VERSION, "0.9.0", `${VERSION}-rc.1`, `${VERSION}+b.7`]) {
      put(root, FILE, setting(`"${allowed}"`));
      const result = cli(root, "new", "reference", `Page ${allowed}`);
      expect({ allowed, exit: result.exit, stderr: result.stderr }).toEqual({ allowed, exit: 0, stderr: "" });
    }
    for (const higher of [HIGHER, `${HIGHER}-rc.1`]) {
      put(root, FILE, setting(`"${higher}"`));
      refused(root, NEW, higher);
    }
  });
}, 60_000);

test("a value that is not a full version stops writing and is not shown", () => {
  withProject((root) => {
    for (const value of ['"1.3"', '"v1.3.0"', "5", "true", '["1.0.0"]', `"${SECRET}"`]) {
      put(root, FILE, setting(value));
      refused(root, NEW, null);
      expect(cli(root, "read", "reference/rules").exit).toBe(0);
    }
    for (const argv of [NEW, ["check"], ["sync", "--dry-run"], ["migrate", "--dry-run"]]) {
      const result = cli(root, ...argv);
      expect(result.stdout + result.stderr).not.toContain("made-up-token");
    }
    const long = `${HIGHER}+${"a".repeat(200)}`;
    put(root, FILE, setting(`"${long}"`));
    refused(root, NEW, long.slice(0, 80));
  });
}, 60_000);

/** Plain, with a byte-order mark, and with CRLF line ends. */
const spellings = (content: string) => [content, `\uFEFF${content}`, content.replaceAll("\n", "\r\n")];

test("a broken file that shows a sign of a minimum stops writing", () => {
  withProject((root) => {
    for (const content of [
      '[format]\nminimum = "1.0.0"\nbroken = \n',
      "[format\nminimum = 1\n",
      '[ "format"   # typo\n',
      "[export]\nname =\n[format]\n",
      'note = """\ntext\n"""\n[format]\nname =\n',
      "note = '''\ntext\n'''\nformat.minimum =\n",
      '# """\n[format]\nname =\n',
      'format = { minimum = "1.0.0"\n',
      "format . 'minimum' = 1\nname =\n",
      // Two quotes inside a text do not end it: the header after the text is a real one.
      "note = '''\na = ''\n'''\n[format]\nminimum = \"99.0.0\"\nname =\n",
      'note = """\na = ""\n"""\n[format]\nminimum = "99.0.0"\nname =\n',
      'note = """a""""""""\n[format]\nminimum = "99.0.0"\n',
      "note = '''a''''''''\n[format]\nminimum = \"99.0.0\"\n",
    ]) {
      for (const spelled of spellings(content)) {
        put(root, FILE, spelled);
        refused(root, NEW, null);
      }
    }
    expect(cli(root, "read", "reference/rules").exit).toBe(0);
  });
}, 180_000);

test("a broken file without that sign writes, with one warning on stderr", () => {
  withProject((root) => {
    const contents = [
      '[export]\nformat = "csv"\nname =\n',
      "[export]\nformat.minimum = 1\nname =\n",
      "[export]\nformat = {}\nname =\n",
      "format.other = 1\nname =\n",
      'note = """\n[format]\nformat.minimum = 1\n"""\nname =\n',
      "note = '''\n[format]\nformat = {\n'''\nname =\n",
      'note = """\n[format]\n',
      "name = \nformatting = 1\n# [format]\n",
      // Two quotes inside a text do not end it: the header is part of the text.
      "note = '''\na = ''\n[format]\n'''\nname =\n",
      'note = """\na = ""\n[format]\n"""\nname =\n',
    ];
    for (const [at, content] of contents.entries()) {
      put(root, FILE, content);
      const result = cli(root, "new", "reference", `Page ${at}`, "--json");
      expect({ content, exit: result.exit }).toEqual({ content, exit: 0 });
      expect(JSON.parse(result.stdout).kind).toBeString();
      expect(result.stderr).toBe(
        `warning: ${FILE} can't be read as TOML. A minimum version for writing, if there is one, was not read.\n`,
      );
    }
    // The parser stops at a large whole number, which is valid TOML: the reason says so.
    put(root, FILE, "big = 18446744073709551616\n");
    const big = cli(root, "new", "reference", "Big number");
    expect({ exit: big.exit, stderr: big.stderr }).toEqual({
      exit: 0,
      stderr: `warning: ${FILE} can't be read as TOML: a whole number beyond 2^53 must be written in quotes. A minimum version for writing, if there is one, was not read.\n`,
    });
  });
}, 120_000);

test("each refusal of an unreadable setting has its own words", () => {
  withProject((root) => {
    for (const [content, words] of [
      [setting('"1.3"'), 'Give a full version such as "1.2.3", or remove the setting.'],
      ["[format]\nname =\n", "The file can't be read as TOML. Correct the file, or remove the setting."],
      [
        'big = 18446744073709551616\n[format]\nminimum = "1.0.0"\n',
        "The file can't be read as TOML: a whole number beyond 2^53 must be written in quotes. Correct the file, or remove the setting.",
      ],
    ] as const) {
      put(root, FILE, content);
      const result = cli(root, ...NEW, "--json");
      expect({ content, message: JSON.parse(result.stderr).message }).toEqual({
        content,
        message: `the minimum version for writing can't be read ([format] minimum in ${FILE}). ${words}`,
      });
    }
  });
}, 60_000);

/** Run `argv` while another run holds the lock, and put `after` in place before the lock is freed. */
async function acrossWait(root: string, argv: readonly string[], after: string): Promise<Result> {
  const commonDir = resolveGitCommonDir(root) as string;
  const lock = advisoryLockPath(commonDir, "check-sync");
  mkdirSync(advisoryDir(commonDir), { recursive: true });
  const now = Date.now();
  writeFileSync(
    lock,
    JSON.stringify({
      schema: 1,
      owner: "another-run",
      pid: process.pid,
      hostname: hostname(),
      processStartIdentity: null,
      acquiredAt: now,
      updatedAt: now,
    }),
  );
  const child = Bun.spawn([process.execPath, CLI, ...argv], {
    cwd: root,
    env: { ...process.env, OPUM_CONTEXT_AGENT_PLUGINS: "off" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stop = setTimeout(() => child.kill(), 30_000);
  try {
    let stderr = "";
    let released = false;
    const decoder = new TextDecoder();
    const reader = child.stderr.getReader();
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      stderr += decoder.decode(read.value, { stream: true });
      // The notice comes after two seconds of waiting, so the first read is long over.
      if (!released && stderr.includes("waiting for another run")) {
        put(root, FILE, after);
        rmSync(lock);
        released = true;
      }
    }
    expect(released).toBe(true);
    return {
      exit: await child.exited,
      stdout: await new Response(child.stdout).text(),
      stderr: stderr.replace(/^waiting for another run.*\n/gmu, ""),
    };
  } finally {
    clearTimeout(stop);
  }
}

test("a command that waited for the lock uses the settings as they are after the wait", async () => {
  const bad = `${NO_TRACKER}\n[reconcile]\noverrides = 5\n`;
  for (const argv of [["check"], ["sync", "--dry-run"]]) {
    const root = mkdtempSync(join(tmpdir(), "octx994-wait-"));
    try {
      put(root, FILE, bad);
      put(root, "docs/reference/rules.md", PAGE);
      // A linked task makes `check` and `sync` use these settings.
      put(root, "docs/stories/linked.md", "---\ntype: Story\ntitle: Linked\ntasks:\n  - T-1\n---\n# Linked\n");
      const git = ["git", "-c", "user.email=test@example.com", "-c", "user.name=Test"];
      for (const step of [
        ["init", "-q"],
        ["add", "-A"],
        ["commit", "-q", "-m", "init"],
      ]) {
        expect(Bun.spawnSync([...git, ...step], { cwd: root }).exitCode).toBe(0);
      }
      expect(cli(root, ...argv).stderr).toContain("overrides");

      const result = await acrossWait(root, argv, setting(`"${HIGHER}"`));
      // The same answer and warning as a run that started with the new settings.
      expect({ argv, ...result }).toEqual({ argv, ...cli(root, ...argv) });
      expect(result.stdout + result.stderr).not.toContain("overrides");
      const lead = argv.includes("--dry-run") ? "a real run would be refused: " : "";
      expect(result.stderr).toContain(`warning: ${lead}${tooOld(HIGHER)}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 120_000);

test("query, read and new name a broken file and repeat no line of it", () => {
  withProject((root) => {
    put(root, FILE, `token = "${SECRET}" oops\n`);
    for (const argv of [["query", "Rules"], ["read", "reference/rules"], NEW]) {
      for (const json of [[], ["--json"]]) {
        const result = cli(root, ...argv.slice(0, 2), ...argv.slice(2).map((a) => `${a}${json.length}`), ...json);
        expect({ argv, exit: result.exit }).toEqual({ argv, exit: 0 });
        const lines = result.stderr.trimEnd().split("\n");
        expect({ argv, lines: lines.length }).toEqual({ argv, lines: 1 });
        expect(lines[0]).toBe(
          argv[0] === "new"
            ? `warning: ${FILE} can't be read as TOML. A minimum version for writing, if there is one, was not read.`
            : `warning: ${FILE} can't be read as TOML; this result does not depend on it, but commands that need the settings, such as sync, stop until it is fixed`,
        );
        expect(result.stdout + result.stderr).not.toContain("made-up-token");
        if (json.length > 0) expect(JSON.parse(result.stdout).schemaVersion).toBeNumber();
      }
    }
    // A command that needs the settings ends as it did, with its own error and no second line.
    const sync = cli(root, "sync", "--json");
    expect(sync.exit).toBe(6);
    expect(sync.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(sync.stderr).error_type).toBe("validation");
  });
}, 120_000);

test("a format that is not a table is the project's own key", () => {
  withProject((root) => {
    for (const [at, content] of [
      'format = "markdown"\n',
      "format = 3\n",
      'format = ["a"]\n',
      '[[format]]\nminimum = "99.0.0"\n',
      "[format]\nother = 1\n",
    ].entries()) {
      put(root, FILE, content);
      const result = cli(root, "new", "reference", `Page ${at}`);
      expect({ content, exit: result.exit, stderr: result.stderr }).toEqual({ content, exit: 0, stderr: "" });
    }
  });
}, 60_000);

/** A write and two reads while the settings file can't be opened. */
function unopened(root: string): void {
  for (const argv of [NEW, ["read", "reference/rules"], ["query", "Rules"]]) {
    const result = cli(root, ...argv, "--json");
    expect({ argv, exit: result.exit, stderr: result.stderr }).toEqual({ argv, exit: 0, stderr: unopenedLine });
    expect(JSON.parse(result.stdout).schemaVersion).toBeNumber();
  }
}

test("a folder named config.toml stops no write and is named once", () => {
  withProject((root) => {
    rmSync(join(root, FILE));
    mkdirSync(join(root, FILE));
    unopened(root);
  });
}, 60_000);

test.skipIf(onWindows || process.getuid?.() === 0)(
  "a config.toml without read rights stops no write",
  () => {
    withProject((root) => {
      put(root, FILE, setting(`"${HIGHER}"`));
      chmodSync(join(root, FILE), 0o000);
      try {
        unopened(root);
      } finally {
        chmodSync(join(root, FILE), 0o600);
      }
    });
  },
  60_000,
);

test("a missing file says nothing", () => {
  withProject((root) => {
    rmSync(join(root, FILE));
    for (const argv of [NEW, ["read", "reference/rules"], ["query", "Rules"]]) {
      const result = cli(root, ...argv);
      expect({ argv, exit: result.exit, stderr: result.stderr }).toEqual({ argv, exit: 0, stderr: "" });
    }
  });
}, 60_000);

test("reads, --dry-run and check keep their exit code and say what is refused", () => {
  withProject((root) => {
    const commands = [
      ["read", "reference/rules"],
      ["query", "Rules"],
      ["validate"],
      ["check"],
      ["sync", "--dry-run"],
      ["replace", "Rules", "Laws", "--dry-run"],
      ["rename", "reference/rules", "reference/laws", "--dry-run"],
    ];
    const free = commands.map((argv) => cli(root, ...argv).exit);
    put(root, FILE, setting(`"${HIGHER}"`));
    const before = files(root);
    for (const [at, argv] of commands.entries()) {
      const result = cli(root, ...argv, "--json");
      expect({ argv, exit: result.exit }).toEqual({ argv, exit: free[at] as number });
      const warnings = result.stderr.split("\n").filter((line) => line.includes("minimum in"));
      const expected = argv.includes("--dry-run")
        ? [`warning: a real run would be refused: ${tooOld(HIGHER)}`]
        : argv[0] === "check"
          ? [`warning: ${tooOld(HIGHER)}`]
          : [];
      expect({ argv, warnings }).toEqual({ argv, warnings: expected });
      if (result.exit === 0) expect(JSON.parse(result.stdout).schemaVersion).toBeNumber();
    }
    expect(files(root)).toEqual(before);
  });
}, 120_000);

test("a project that has not moved counts .lore/config.toml, and the minimum comes first", () => {
  withProject((root) => {
    put(root, OLD_FILE, setting(`"${HIGHER}"`));
    for (const argv of [NEW, ["init"], ["migrate"]]) refused(root, argv, HIGHER, OLD_FILE);
    const before = files(root);
    const dry = cli(root, "migrate", "--dry-run", "--json");
    expect(JSON.parse(dry.stdout).data.message).toEndWith(
      `\`opum-context migrate\` would refuse: ${tooOld(HIGHER, OLD_FILE)}.`,
    );
    expect(files(root)).toEqual(before);
  }, ".lore");
}, 60_000);

test("with both folders the minimum text wins over the folder refusal", () => {
  withProject((root) => {
    mkdirSync(join(root, ".lore"));
    put(root, FILE, setting(`"${HIGHER}"`));
    for (const argv of [NEW, ["migrate"]]) refused(root, argv);
  });
}, 60_000);

test("an already migrated project gets the same answer from migrate", () => {
  withProject((root) => {
    put(root, FILE, setting(`"${HIGHER}"`));
    const result = cli(root, "migrate", "--json");
    expect({ exit: result.exit, stderr: result.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(result.stdout).data.outcome).toBe("already-migrated");
  });
}, 60_000);

test("init never writes the field", () => {
  const root = mkdtempSync(join(tmpdir(), "octx994-init-"));
  try {
    Bun.spawnSync(["git", "init", "-q", root]);
    expect(cli(root, "init", "--no-tracker", "--tracker", "none").exit).toBe(0);
    expect(readFileSync(join(root, FILE), "utf8")).not.toMatch(/^\s*(\[\s*format|format\s*[.=])/mu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// A named pipe hands its text out once: a second read in the same run would wait for ever.
describe.skipIf(onWindows)("one run reads the file once", () => {
  test("sync checks the minimum and loads its settings from one read", async () => {
    const root = mkdtempSync(join(tmpdir(), "octx994-once-"));
    try {
      Bun.spawnSync(["git", "init", "-q", root]);
      put(root, "docs/reference/rules.md", PAGE);
      mkdirSync(join(root, ".opum/context"), { recursive: true });
      const pipe = join(root, FILE);
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      expect(statSync(pipe).isFIFO()).toBe(true);
      const writer = Bun.spawn([
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(process.argv[1], ${JSON.stringify(setting('"0.1.0"'))})`,
        pipe,
      ]);
      const sync = Bun.spawn([process.execPath, CLI, "sync"], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const stop = setTimeout(() => sync.kill(), 20_000);
      const exit = await sync.exited;
      clearTimeout(stop);
      writer.kill();
      expect({ exit, stderr: await new Response(sync.stderr).text() }).toEqual({ exit: 0, stderr: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
