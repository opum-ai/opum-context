import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveAndDeleteBacklog, type ZipWriter } from "../src/backlog-archive";
import { applyAgentsBridge } from "../src/commands/agents";
import { writeFileAtomic, writeManyAtomicOrRollback } from "../src/commands/fswrite";
import { runRename } from "../src/commands/rename";
import { runReplace } from "../src/commands/replace";
import { runSupersede } from "../src/commands/supersede";
import { buildSkillDoc } from "../src/core/agent-bridge";
import { EXIT_CODES, EXIT_OK, exitCodeFor, LoreError } from "../src/errors";
import type { OutputContext } from "../src/output";
import { capture } from "./helpers";

const JSON_CTX: OutputContext = { mode: "json", color: false };
const skipPerms = process.platform === "win32" || process.getuid?.() === 0;

const exactZip: ZipWriter = {
  write(zipAbs, files) {
    const blob = [...files.entries()].map(([name, data]) => [name, Buffer.from(data).toString("base64")]);
    writeFileSync(zipAbs, JSON.stringify(blob));
  },
  read(zipAbs) {
    const out = new Map<string, Uint8Array>();
    for (const [name, b64] of JSON.parse(readFileSync(zipAbs, "utf8")) as [string, string][]) {
      out.set(name, new Uint8Array(Buffer.from(b64, "base64")));
    }
    return out;
  },
};

function mkRoot(): string {
  return mkdtempSync(join(tmpdir(), "octx961-rollback-"));
}

function writeAt(root: string, rel: string, contents: string): string {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, contents);
  return abs;
}

function tempFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (name.startsWith(".lore-sync-tmp") || name.startsWith(".lore-nofollow-tmp")) {
        out.push(abs);
      } else if (lstatSync(abs).isDirectory()) {
        walk(abs);
      }
    }
  };
  walk(root);
  return out;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to throw");
}

function caughtSync(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to throw");
}

describe("OCTX-961 a failed multi-file write puts every file back", () => {
  test.skipIf(skipPerms)("rename: a failed second write restores files and mode, rerun applies once", async () => {
    const root = mkRoot();
    const zzz = join(root, "docs/zzz");
    try {
      writeAt(root, "docs/reference/orders.md", "---\ntype: Reference\n---\nOrders.\n");
      const bulk = writeAt(
        root,
        "docs/stories/bulk.md",
        "---\ntype: Story\n---\nUses [orders](../reference/orders.md).\n",
      );
      const order = readFileSync(join(root, "docs/reference/orders.md"), "utf8");
      const bulkBefore = readFileSync(bulk, "utf8");
      chmodSync(bulk, 0o640);
      mkdirSync(zzz, { recursive: true });
      chmodSync(zzz, 0o555);

      const thrown = await caught(
        runRename({
          root,
          output: JSON_CTX,
          args: ["reference/orders", "zzz/orders"],
          stdout: capture(),
          stderr: capture(),
          backend: "backlog" as const,
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("nothing was changed");
      expect(readFileSync(join(root, "docs/reference/orders.md"), "utf8")).toBe(order);
      expect(readFileSync(bulk, "utf8")).toBe(bulkBefore);
      expect(statSync(bulk).mode & 0o777).toBe(0o640);
      expect(existsSync(join(root, "docs/index.md"))).toBe(false);
      expect(existsSync(join(root, "docs/stories/index.md"))).toBe(false);
      expect(existsSync(join(root, "docs/zzz/orders.md"))).toBe(false);
      expect(tempFiles(root)).toEqual([]);

      chmodSync(zzz, 0o755);
      await runRename({
        root,
        output: JSON_CTX,
        args: ["reference/orders", "zzz/orders"],
        stdout: capture(),
        stderr: capture(),
        backend: "backlog" as const,
      });
      expect(existsSync(join(root, "docs/reference/orders.md"))).toBe(false);
      expect(existsSync(join(root, "docs/zzz/orders.md"))).toBe(true);
      const bulkAfter = readFileSync(bulk, "utf8");
      expect(bulkAfter).toContain("[orders](../zzz/orders.md)");
      expect(bulkAfter).not.toContain("../reference/orders.md");
    } finally {
      chmodSync(zzz, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("supersede: a failed second write restores the first file and mode", () => {
    const root = mkRoot();
    const decisions = join(root, "docs/decisions");
    try {
      const oldAbs = writeAt(root, "docs/adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
      const newAbs = writeAt(root, "docs/decisions/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
      chmodSync(oldAbs, 0o640);
      chmodSync(decisions, 0o555);
      const oldBefore = readFileSync(oldAbs, "utf8");
      const newBefore = readFileSync(newAbs, "utf8");

      const thrown = caughtSync(() =>
        runSupersede({
          root,
          output: JSON_CTX,
          args: ["adr/0007-old", "decisions/0012-new"],
          stdout: capture(),
          stderr: capture(),
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("nothing was changed");
      expect(readFileSync(oldAbs, "utf8")).toBe(oldBefore);
      expect(statSync(oldAbs).mode & 0o777).toBe(0o640);
      expect(readFileSync(newAbs, "utf8")).toBe(newBefore);
      expect(tempFiles(root)).toEqual([]);

      chmodSync(decisions, 0o755);
      const code = runSupersede({
        root,
        output: JSON_CTX,
        args: ["adr/0007-old", "decisions/0012-new"],
        stdout: capture(),
        stderr: capture(),
      });
      expect(code).toBe(EXIT_OK);
      expect(readFileSync(oldAbs, "utf8")).toContain("superseded_by");
      expect(readFileSync(oldAbs, "utf8")).toContain("decisions/0012-new");
      expect(readFileSync(newAbs, "utf8")).toContain("supersedes");
    } finally {
      chmodSync(decisions, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("replace: a failed second write restores the first file; rerun applies once", () => {
    const root = mkRoot();
    const bDir = join(root, "docs/b");
    try {
      const one = writeAt(root, "docs/a/one.md", "a\n");
      writeAt(root, "docs/b/two.md", "a\n");
      chmodSync(one, 0o640);
      chmodSync(bDir, 0o555);

      const thrown = caughtSync(() =>
        runReplace({ root, output: JSON_CTX, args: ["a", "aa"], stdout: capture(), stderr: capture() }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("nothing was changed");
      expect(readFileSync(one, "utf8")).toBe("a\n");
      expect(statSync(one).mode & 0o777).toBe(0o640);
      expect(readFileSync(join(root, "docs/b/two.md"), "utf8")).toBe("a\n");
      expect(tempFiles(root)).toEqual([]);

      chmodSync(bDir, 0o755);
      runReplace({ root, output: JSON_CTX, args: ["a", "aa"], stdout: capture(), stderr: capture() });
      expect(readFileSync(one, "utf8")).toBe("aa\n");
      expect(readFileSync(join(root, "docs/b/two.md"), "utf8")).toBe("aa\n");
    } finally {
      chmodSync(bDir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("agents: a failed second write removes the first file; rerun creates both", () => {
    const root = mkRoot();
    try {
      mkdirSync(join(root, ".claude/skills/lore"), { recursive: true });
      chmodSync(root, 0o555);
      const thrown = caughtSync(() => applyAgentsBridge({ root, force: false, check: false }));
      chmodSync(root, 0o755);
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("nothing was changed");
      expect(existsSync(join(root, ".claude/skills/lore/SKILL.md"))).toBe(false);
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
      expect(tempFiles(root)).toEqual([]);

      const result = applyAgentsBridge({ root, force: false, check: false });
      expect(result.files.map((f) => f.action)).toEqual(["created", "created"]);
      expect(readFileSync(join(root, ".claude/skills/lore/SKILL.md"), "utf8")).toBe(buildSkillDoc());
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
    } finally {
      chmodSync(root, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("agents: a failed removal in finish restores the writes already made", () => {
    const root = mkRoot();
    const skillDir = join(root, ".claude/skills/lore");
    try {
      writeAt(root, ".opum/context/config.toml", '[agents]\nskill_source = "plugin"\n');
      const skill = writeAt(root, ".claude/skills/lore/SKILL.md", buildSkillDoc());
      chmodSync(skill, 0o640);
      chmodSync(skillDir, 0o555);
      const thrown = caughtSync(() => applyAgentsBridge({ root, force: true, check: false, includeCodex: true }));
      chmodSync(skillDir, 0o755);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("nothing was changed");
      expect(readFileSync(skill, "utf8")).toBe(buildSkillDoc());
      expect(statSync(skill).mode & 0o777).toBe(0o640);
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
      expect(tempFiles(root)).toEqual([]);

      applyAgentsBridge({ root, force: true, check: false, includeCodex: true });
      expect(existsSync(skill)).toBe(false);
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
    } finally {
      chmodSync(skillDir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("OCTX-961 writeManyAtomicOrRollback errors, mode and finish", () => {
  test("a restore failure names every file not restored and never says nothing was changed", () => {
    const dir = mkRoot();
    try {
      const a = join(dir, "a.md");
      writeFileSync(a, "a-before");
      let call = 0;
      const writeAtomic = (abs: string, contents: string | Buffer, rel: string): void => {
        call += 1;
        if (call === 1) {
          writeFileAtomic(abs, contents, rel);
          return;
        }
        if (call === 2) throw new Error("original write failure");
        throw new Error("rollback failed");
      };
      const thrown = caughtSync(() =>
        writeManyAtomicOrRollback(
          [
            { abs: a, relPath: "a.md", before: Buffer.from("a-before"), after: "a-after" },
            { abs: join(dir, "b.md"), relPath: "b.md", before: undefined, after: "b-after" },
          ],
          writeAtomic,
        ),
      );
      const message = (thrown as Error).message;
      expect(message).toContain("original write failure");
      expect(message).toContain("a.md");
      expect(message).toContain("not restored");
      expect(message).not.toContain("nothing was changed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rollback restores the old mode as well as the old bytes", () => {
    const dir = mkRoot();
    try {
      const a = join(dir, "a.md");
      writeFileSync(a, "before");
      chmodSync(a, 0o640);
      let call = 0;
      const writeAtomic = (abs: string, contents: string | Buffer, rel: string): void => {
        call += 1;
        if (call === 2) throw new Error("second write failed");
        writeFileAtomic(abs, contents, rel);
        chmodSync(abs, 0o666);
      };
      expect(() =>
        writeManyAtomicOrRollback(
          [
            { abs: a, relPath: "a.md", before: Buffer.from("before"), after: "after" },
            { abs: join(dir, "b.md"), relPath: "b.md", before: undefined, after: "b" },
          ],
          writeAtomic,
        ),
      ).toThrow(/nothing was changed/);
      expect(readFileSync(a, "utf8")).toBe("before");
      // Windows has no Unix modes: every writable file reads as 0666 there.
      if (process.platform !== "win32") expect(statSync(a).mode & 0o777).toBe(0o640);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a finish step's undo runs before writes are restored: a moved file returns to its old name", () => {
    const dir = mkRoot();
    try {
      const src = join(dir, "src.md");
      const dst = join(dir, "dst.md");
      writeFileSync(src, "old");
      const thrown = caughtSync(() =>
        writeManyAtomicOrRollback(
          [{ abs: src, relPath: "docs/src.md", before: Buffer.from("old"), after: "new" }],
          writeFileAtomic,
          (onRollback) => {
            renameSync(src, dst);
            onRollback(() => renameSync(dst, src), "docs/src.md");
            throw new Error("finish failed");
          },
        ),
      );
      expect((thrown as Error).message).toContain("finish failed");
      expect((thrown as Error).message).toContain("nothing was changed");
      expect(existsSync(dst)).toBe(false);
      expect(readFileSync(src, "utf8")).toBe("old");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OCTX-961-2 repair: exact bytes and refusals restored", () => {
  test.skipIf(skipPerms)("replace: a failed later write restores a Windows-1252 page byte for byte", () => {
    const root = mkRoot();
    const bDir = join(root, "docs/b");
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      const a = join(root, "docs/a.md");
      const before = Buffer.from([0x61, 0x20, 0xe9, 0x0a]); // "a \xE9\n" in Windows-1252
      writeFileSync(a, before);
      writeAt(root, "docs/b/two.md", "a\n");
      chmodSync(bDir, 0o555);

      const thrown = caughtSync(() =>
        runReplace({ root, output: JSON_CTX, args: ["a", "b"], stdout: capture(), stderr: capture() }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect((thrown as LoreError).message).toContain("nothing was changed");
      expect(readFileSync(a).equals(before)).toBe(true);
      expect(readFileSync(join(root, "docs/b/two.md"), "utf8")).toBe("a\n");
    } finally {
      chmodSync(bDir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("supersede: works when docs/ itself is a symlink to a folder", () => {
    const root = mkRoot();
    try {
      writeAt(root, "documentation/adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
      writeAt(root, "documentation/adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
      symlinkSync(join(root, "documentation"), join(root, "docs"));
      const code = runSupersede({
        root,
        output: JSON_CTX,
        args: ["adr/0007-old", "adr/0012-new"],
        stdout: capture(),
        stderr: capture(),
      });
      const oldPath = join(root, "documentation/adr/0007-old.md");
      const newPath = join(root, "documentation/adr/0012-new.md");
      expect(code).toBe(EXIT_OK);
      expect(readFileSync(oldPath, "utf8")).toContain("superseded_by: adr/0012-new");
      expect(readFileSync(newPath, "utf8")).toContain("supersedes: adr/0007-old");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("supersede: writes nothing through a symlinked page below docs/", () => {
    const root = mkRoot();
    try {
      const oldAbs = writeAt(root, "documentation/adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
      const realNew = writeAt(root, "documentation/adr/0012-new-real.md", "---\ntype: ADR\n---\nNew.\n");
      symlinkSync(realNew, join(root, "documentation/adr/0012-new.md"));
      symlinkSync(join(root, "documentation"), join(root, "docs"));
      const oldBefore = readFileSync(oldAbs, "utf8");
      const newBefore = readFileSync(realNew, "utf8");
      const thrown = caughtSync(() =>
        runSupersede({
          root,
          output: JSON_CTX,
          args: ["adr/0007-old", "adr/0012-new"],
          stdout: capture(),
          stderr: capture(),
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect(readFileSync(oldAbs, "utf8")).toBe(oldBefore);
      expect(readFileSync(realNew, "utf8")).toBe(newBefore);
      expect(lstatSync(join(root, "documentation/adr/0012-new.md")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("rename: a 0444 page is refused denied, naming it, before any write", async () => {
    const root = mkRoot();
    const source = join(root, "docs/a.md");
    try {
      writeAt(root, "docs/a.md", "---\ntype: Reference\n---\nA.\n");
      const inbound = writeAt(root, "docs/uses.md", "---\ntype: Story\n---\nSee [a](a.md).\n");
      chmodSync(source, 0o444);
      const sourceBefore = readFileSync(source, "utf8");
      const inboundBefore = readFileSync(inbound, "utf8");
      const thrown = await caught(
        runRename({
          root,
          output: JSON_CTX,
          args: ["a", "b"],
          stdout: capture(),
          stderr: capture(),
          backend: "none",
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("docs/a.md");
      expect(readFileSync(source, "utf8")).toBe(sourceBefore);
      expect(readFileSync(inbound, "utf8")).toBe(inboundBefore);
      expect(existsSync(join(root, "docs/b.md"))).toBe(false);
    } finally {
      if (existsSync(source)) chmodSync(source, 0o644);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(skipPerms)("supersede: a 0444 page is refused denied, naming it, before any write", () => {
    const root = mkRoot();
    const oldAbs = join(root, "docs/adr/0007-old.md");
    const newAbs = join(root, "docs/adr/0012-new.md");
    try {
      writeAt(root, "docs/adr/0007-old.md", "---\ntype: ADR\n---\nOld.\n");
      writeAt(root, "docs/adr/0012-new.md", "---\ntype: ADR\n---\nNew.\n");
      chmodSync(newAbs, 0o444);
      const oldBefore = readFileSync(oldAbs, "utf8");
      const newBefore = readFileSync(newAbs, "utf8");
      const thrown = caughtSync(() =>
        runSupersede({
          root,
          output: JSON_CTX,
          args: ["adr/0007-old", "adr/0012-new"],
          stdout: capture(),
          stderr: capture(),
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("denied");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.denied);
      expect((thrown as LoreError).message).toContain("docs/adr/0012-new.md");
      expect(readFileSync(oldAbs, "utf8")).toBe(oldBefore);
      expect(readFileSync(newAbs, "utf8")).toBe(newBefore);
    } finally {
      chmodSync(oldAbs, 0o644);
      chmodSync(newAbs, 0o644);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rename: docs/foo as a regular file is a conflict (exit 5), nothing written", async () => {
    const root = mkRoot();
    try {
      const source = writeAt(root, "docs/a.md", "---\ntype: Reference\n---\nA.\n");
      const blocker = writeAt(root, "docs/foo", "not a directory\n");
      const sourceBefore = readFileSync(source, "utf8");
      const thrown = await caught(
        runRename({
          root,
          output: JSON_CTX,
          args: ["a", "foo/b"],
          stdout: capture(),
          stderr: capture(),
          backend: "none",
        }),
      );
      expect(thrown).toBeInstanceOf(LoreError);
      expect((thrown as LoreError).type).toBe("conflict");
      expect(exitCodeFor(thrown)).toBe(EXIT_CODES.conflict);
      expect((thrown as LoreError).message).toContain("docs/foo");
      expect(readFileSync(source, "utf8")).toBe(sourceBefore);
      expect(readFileSync(blocker, "utf8")).toBe("not a directory\n");
      expect(existsSync(join(root, "docs/foo/b.md"))).toBe(false);
      expect(existsSync(join(root, "docs/foo/index.md"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("OCTX-961 backlog archive staging check and inventory cleanup", () => {
  function archiveRoot(): string {
    const root = mkRoot();
    writeAt(root, "backlog/tasks/a.md", "alpha\n");
    writeAt(root, "backlog/config.yml", "auto_commit: false\n");
    return root;
  }

  test("an existing staging path is refused before any archive or inventory file is built", () => {
    const root = archiveRoot();
    try {
      mkdirSync(join(root, ".opum/context/cutover/staging-backlog-dup"), { recursive: true });
      expect(() => archiveAndDeleteBacklog(root, exactZip, "dup")).toThrow(/already exists/);
      expect(existsSync(join(root, ".opum/context/archive/backlog-dup.zip"))).toBe(false);
      expect(existsSync(join(root, ".opum/context/archive/backlog-dup.inventory.json"))).toBe(false);
      expect(existsSync(join(root, ".opum/context/archive"))).toBe(false);
      expect(existsSync(join(root, "backlog/config.yml"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cleanup removes the inventory file as well as the zip when verification fails", () => {
    const root = archiveRoot();
    const failingZip: ZipWriter = {
      write: exactZip.write,
      read: () => {
        throw new Error("verify read failed");
      },
    };
    try {
      expect(() => archiveAndDeleteBacklog(root, failingZip, "vf")).toThrow(/verify read failed/);
      expect(existsSync(join(root, ".opum/context/archive/backlog-vf.zip"))).toBe(false);
      expect(existsSync(join(root, ".opum/context/archive/backlog-vf.inventory.json"))).toBe(false);
      expect(existsSync(join(root, "backlog/config.yml"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
