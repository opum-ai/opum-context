import { expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { hardLinkProblem, linkTargetProblem, temporaryRoots } from "./preload-symlink-guard";

// One folder can have two spellings, such as a short and a long name. The two are stand-ins here,
// so this runs on every system.
test("the link guard accepts both spellings of the temporary folder, and no other folder", () => {
  const first = resolve("/stand-in/SHORT~1/temp");
  const second = resolve("/stand-in/long-name/temp");
  const temporary = temporaryRoots(
    () => first,
    () => second,
  );
  const problems = (target: string) => [
    linkTargetProblem(target, join(second, "link"), temporary),
    hardLinkProblem(target, temporary),
  ];

  expect(problems(join(first, "file"))).toEqual([null, null]);
  expect(problems(join(second, "file"))).toEqual([null, null]);
  for (const problem of problems(resolve("/stand-in/elsewhere/file"))) {
    expect(problem).toContain("refusing to create");
  }
});
