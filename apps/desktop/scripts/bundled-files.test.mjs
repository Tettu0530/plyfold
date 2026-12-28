import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { fileHash, updateFolder } from "./bundled-files.mjs";

let base, folder, main;

const build = async (dir) => {
  await mkdir(join(dir, "scripts"));
  await writeFile(join(dir, "scripts/main.mjs"), "run()");
  await writeFile(join(dir, "package.json"), "{}");
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "plyfold-bundled-test-"));
  folder = join(base, "cli");
  main = join(folder, "scripts/main.mjs");
  expect(await updateFolder(folder, build)).toBe(true);
});
afterEach(() => rm(base, { recursive: true, force: true }));

it("leaves a folder that already holds the files alone", async () => {
  const before = new Date(1_000_000_000_000);
  await utimes(main, before, before);
  expect(await updateFolder(folder, build)).toBe(false);
  expect((await stat(main)).mtimeMs).toBe(before.getTime());
});

it("replaces a folder in which anything differs", async () => {
  const changes = [
    () => writeFile(main, "other"),
    () => writeFile(join(folder, "extra.mjs"), ""),
    () => mkdir(join(folder, "extra")),
    () => rm(join(folder, "package.json")),
    () => rm(folder, { recursive: true }),
  ];
  if (process.platform !== "win32") {
    changes.push(async () => {
      await writeFile(join(base, "elsewhere.mjs"), "run()");
      await rm(main);
      await symlink(join(base, "elsewhere.mjs"), main);
    });
  }
  for (const change of changes) {
    await change();
    expect(await updateFolder(folder, build), String(change)).toBe(true);
    expect(await updateFolder(folder, build)).toBe(false);
    expect(await readFile(main, "utf8")).toBe("run()");
  }
});

it("hashes regular files only", async () => {
  expect(await fileHash(join(folder, "package.json"))).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  expect(await fileHash(folder)).toBe(null);
  expect(await fileHash(join(folder, "none"))).toBe(null);
});
