import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const [root, session] = process.argv.slice(2);
const cli = new URL("./cli/scripts/open-artifact.mjs", import.meta.url);
const workspace = join(root, session);
mkdirSync(workspace, { recursive: true, mode: 0o700 });
process.chdir(workspace);
process.env.OPEN_ARTIFACT_SESSION = session;
process.argv.splice(1, 3, fileURLToPath(cli), "mcp", "--harness", "plyfold");
await import(cli.href);
