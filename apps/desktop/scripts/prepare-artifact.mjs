import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PATCH_REV, patchBundledArtifact } from "./patch-artifact.mjs";

const version = "24.22.3";
const nodeBase = `https://nodejs.org/dist/v${version}`;
const resources = join(import.meta.dirname, "../src-tauri/resources/artifact");
const cli = join(import.meta.dirname, "../node_modules/@open-artifact/cli");
const checksums = {
  "darwin-arm64": "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
  "darwin-x64": "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
  "linux-arm64": "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c",
  "linux-x64": "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb",
  "win32-arm64": "172e320db179ce416fc012b96b9917dacfb442beb081de57c4deaed7b5a24644",
  "win32-x64": "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
};

async function download(url, sha256) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} downloading ${url}`);
  const content = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(content).digest("hex") !== sha256) throw new Error(`Incorrect checksum for ${url}`);
  return content;
}

async function prepareNode(platform, arch) {
  const target = `${platform}-${arch}`;
  const windows = platform === "win32";
  const filename = windows ? `${target}.exe` : target;
  const destination = join(resources, "node", filename);
  const stamp = `${destination}.version`;
  if ((await readFile(stamp, "utf8").catch(() => "")) === version && (await stat(destination).catch(() => null))?.isFile()) return;
  const checksum = checksums[target];
  if (!checksum) throw new Error(`No bundled Node.js binary for ${target}`);
  const staging = await mkdtemp(join(tmpdir(), "plyfold-node-"));
  const pending = `${destination}.${process.pid}.tmp`;
  try {
    let executable;
    if (windows) {
      executable = join(staging, "node.exe");
      await writeFile(executable, await download(`${nodeBase}/win-${arch}/node.exe`, checksum));
    } else {
      const prefix = `node-v${version}-${target}`;
      const suffix = platform === "darwin" ? ".tar.gz" : ".tar.xz";
      const compressed = join(staging, prefix + suffix);
      await writeFile(compressed, await download(`${nodeBase}/${prefix}${suffix}`, checksum));
      execFileSync("tar", ["-xf", compressed, "-C", staging, `${prefix}/bin/node`]);
      executable = join(staging, prefix, "bin", "node");
      await chmod(executable, 0o755);
    }
    await cp(executable, pending);
    await rename(pending, destination);
    await writeFile(stamp, version);
  } finally {
    await rm(pending, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
}

const nodeDir = join(resources, "node");
await mkdir(nodeDir, { recursive: true });
const architectures = process.platform === "darwin" && !process.argv.includes("--dev") ? ["arm64", "x64"] : [process.arch];
await Promise.all(architectures.map((arch) => prepareNode(process.platform, arch)));
const license = join(nodeDir, `LICENSE-node-v${version}`);
if (!(await readFile(license).catch(() => null))) {
  const text = await download(
    `https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`,
    "5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace",
  );
  await writeFile(license, text);
}
const cliDestination = join(resources, "cli");
const cliVersion = `${JSON.parse(await readFile(join(cli, "package.json"), "utf8")).version}+${PATCH_REV}`;
const cliStamp = join(cliDestination, ".plyfold-version");
if ((await readFile(cliStamp, "utf8").catch(() => "")) !== cliVersion) {
  await rm(cliDestination, { recursive: true, force: true });
  await cp(cli, cliDestination, { recursive: true });
  await patchBundledArtifact(cliDestination);
  await writeFile(cliStamp, cliVersion);
}
