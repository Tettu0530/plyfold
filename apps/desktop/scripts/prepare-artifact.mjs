import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileHash, folderHash, updateFolder } from "./bundled-files.mjs";
import { patchBundledArtifact } from "./patch-artifact.mjs";

const version = "24.22.3";
const nodeBase = `https://nodejs.org/dist/v${version}`;
const resources = join(import.meta.dirname, "../src-tauri/resources/artifact");
const cli = join(import.meta.dirname, "../node_modules/@open-artifact/cli");
// What nodejs.org lists in SHASUMS256.txt for the downloads
const checksums = {
  "darwin-arm64": "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
  "darwin-x64": "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
  "linux-arm64": "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c",
  "linux-x64": "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb",
  "win32-arm64": "172e320db179ce416fc012b96b9917dacfb442beb081de57c4deaed7b5a24644",
  "win32-x64": "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
};
// The bin/node in each archive. On Windows the download is the program itself
const executables = {
  "darwin-arm64": "ba7073582822078d8c90bca3facacc46690bc5366fab4b815aeef9148cd6e854",
  "darwin-x64": "796184b9a19ed300b1ba7cd0f7e49558fee9fc0f05080bb036025490a5a2edf3",
  "linux-arm64": "8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f",
  "linux-x64": "a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01",
  "win32-arm64": checksums["win32-arm64"],
  "win32-x64": checksums["win32-x64"],
};
// The folderHash of the published package. After changing its version, take the hash from the package itself: unpack what
// `npm pack @open-artifact/cli@<version>` downloads, and compare its checksum with the one in package-lock.json
const cliChecksum = "5f3b0f8a378cd059353e4ba3245a24f3337ee49723334d65cc7eb7f5cd7552c0";
const licenseChecksum = "5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace";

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
  const checksum = checksums[target];
  if (!checksum) throw new Error(`No bundled Node.js binary for ${target}`);
  // Left by earlier versions of this script
  await rm(`${destination}.version`, { force: true });
  if ((await fileHash(destination)) === executables[target]) return;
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
    if ((await fileHash(executable)) !== executables[target]) throw new Error(`Unexpected Node.js binary for ${target}`);
    await cp(executable, pending);
    await rename(pending, destination);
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
if ((await fileHash(license)) !== licenseChecksum) {
  const text = await download(`https://raw.githubusercontent.com/nodejs/node/v${version}/LICENSE`, licenseChecksum);
  await rm(license, { recursive: true, force: true });
  await writeFile(license, text);
}
// Made anew each time (well under a second) and compared, so what is bundled always comes from the installed package,
// which has to hold exactly what was published
await updateFolder(join(resources, "cli"), async (staging) => {
  await cp(cli, staging, { recursive: true });
  if ((await folderHash(staging)) !== cliChecksum) {
    throw new Error("node_modules/@open-artifact/cli is not the published package. Run npm ci, then try again");
  }
  await patchBundledArtifact(staging);
});
