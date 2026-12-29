// Files the app is built with are kept between builds only while their contents are the expected ones.
import { createHash } from "node:crypto";
import { cp, lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

/** The SHA-256 of a regular file. Null when there is none at `path` (a link does not count) */
export async function fileHash(path) {
  if (!(await lstat(path).catch(() => null))?.isFile()) return null;
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

/** A hash of every name in a folder and what it holds, the same on every system. Null when there is no folder at `dir` */
export async function folderHash(dir) {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return null;
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const lines = await Promise.all(
    entries.map(async (entry) => {
      const path = join(entry.parentPath, entry.name);
      const holds = entry.isDirectory() ? "folder" : ((await fileHash(path)) ?? "other");
      return JSON.stringify([relative(dir, path).replaceAll(sep, "/"), holds]);
    }),
  );
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

/**
 * Makes `destination` hold what `build` writes into an empty folder. It is left alone, times included, when it already
 * does, so that nothing is built again because of it. Returns whether it was replaced
 */
export async function updateFolder(destination, build) {
  const staging = await mkdtemp(join(tmpdir(), "plyfold-bundle-"));
  try {
    await build(staging);
    const [wanted, found] = await Promise.all([folderHash(staging), folderHash(destination)]);
    if (wanted === found) return false;
    await rm(destination, { recursive: true, force: true });
    await cp(staging, destination, { recursive: true });
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
