// A link that cannot be read, as programs from the Windows store are, simulated on any machine.

import { afterAll, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const real = { readlinkSync: fs.readlinkSync, native: fs.realpathSync.native, realpathSync: fs.realpathSync };
/** Each unreadable link, with where its real path leads; null when that cannot be told either. */
const unreadable = new Map<string, string | null>();

const native = (path: string): string => {
  if (!unreadable.has(path)) return real.native(path);
  const target = unreadable.get(path);
  if (typeof target !== "string") throw new Error("EINVAL");
  return real.native(target);
};

mock.module("node:fs", () => ({
  ...fs,
  readlinkSync: (path: string) => {
    if (unreadable.has(path)) throw new Error("EINVAL");
    return real.readlinkSync(path);
  },
  realpathSync: Object.assign((path: string) => real.realpathSync(path), { native }),
}));

const { findProgram, planStart } = await import("../src/adapters/start-program");

const base = fs.mkdtempSync(join(real.native(tmpdir()), "opum-store-"));
afterAll(() => {
  unreadable.clear();
  fs.rmSync(base, { recursive: true, force: true });
});

const dir = (...parts: string[]): string => {
  const path = join(base, ...parts);
  fs.mkdirSync(path, { recursive: true });
  return path;
};
const home = dir("home");
const project = dir("home", "project");
dir("home", "project", ".git");
const store = dir("store");
const later = dir("later");
for (const file of [join(project, "git.exe"), join(store, "app.exe"), join(later, "git.exe")])
  fs.writeFileSync(file, "");
const link = join(store, "git.exe");
fs.symlinkSync(join(store, "app.exe"), link);

const place = { home, startFolder: project, platform: "win32" as const };
const env = { PATH: [store, later].join(";"), PATHEXT: ".exe" };
const find = (): string | null => findProgram("git", env, "win32", place);

test("an unreadable link is accepted, unless its real path may not start", () => {
  unreadable.set(link, null);
  expect(find()).toBe(link);
  unreadable.set(link, join(store, "app.exe"));
  expect(find()).toBe(link);
  unreadable.set(link, join(project, "git.exe"));
  expect(find()).toBe(join(later, "git.exe"));
});

test("a hook call keeps the order of the PATH around an unreadable link", () => {
  unreadable.set(link, join(project, "git.exe"));
  const plan = planStart("git", ["commit"], { ...env, PATH: [project, store, later].join(";") }, place);
  expect(plan.argv[0]).toBe(join(later, "git.exe"));
  expect(plan.env.PATH).toBe([store, later, project].join(";"));
});
