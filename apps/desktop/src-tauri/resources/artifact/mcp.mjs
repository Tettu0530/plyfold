import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const [root, legacyRoot, session] = process.argv.slice(2);
const cli = new URL("./cli/scripts/open-artifact.mjs", import.meta.url);
// Workspaces created by earlier versions stay where their artifacts point; new ones live outside Open Artifact's home.
const legacy = join(legacyRoot, session);
const workspace = existsSync(legacy) ? legacy : join(root, session);
mkdirSync(workspace, { recursive: true, mode: 0o700 });
process.chdir(workspace);
process.env.OPEN_ARTIFACT_SESSION = session;
process.argv.splice(1, 4, fileURLToPath(cli), "mcp", "--harness", "plyfold");
await import(cli.href);
