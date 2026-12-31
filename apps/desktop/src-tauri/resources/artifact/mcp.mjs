import { fileURLToPath } from "node:url";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const [root, legacyRoot, session] = process.argv.slice(2);
const cli = new URL("./cli/scripts/open-artifacts.mjs", import.meta.url);
// New workspaces live outside Open Artifact's home, which refuses to hold artifacts. The app moves older ones there at
// startup; one still in the old place (it could not be moved) stays in use only while it holds something.
const legacy = join(legacyRoot, session);
const inUse = (dir) => {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
};
const workspace = inUse(legacy) ? legacy : join(root, session);
mkdirSync(workspace, { recursive: true, mode: 0o700 });
process.chdir(workspace);
process.env.OPEN_ARTIFACTS_SESSION = session;
process.argv.splice(1, 4, fileURLToPath(cli), "mcp", "--harness", "plyfold");
await import(cli.href);
