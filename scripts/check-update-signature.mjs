#!/usr/bin/env node
// Check an update file against its .sig, the way installed copies of Plyfold do before they install it.
//   node scripts/check-update-signature.mjs <tauri.conf.json> <version> <file>...
// Each <file> needs <file>.sig beside it. The signature is minisign's prehashed Ed25519, and its trusted comment names the version.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const [conf, version, ...files] = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: node scripts/check-update-signature.mjs <tauri.conf.json> <version> <file>...");
  process.exit(2);
}

const base64 = (s) => Buffer.from(s, "base64");
const lines = (s) => base64(s).toString("utf8").split("\n");

// "Ed", 8 bytes of key id, 32 bytes of key
const published = base64(lines(JSON.parse(readFileSync(conf, "utf8")).plugins.updater.pubkey)[1]);
const key = createPublicKey({
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), published.subarray(10)]),
  format: "der",
  type: "spki",
});

function problem(file) {
  const [, first, comment = "", second = ""] = lines(readFileSync(`${file}.sig`, "utf8"));
  const signature = base64(first ?? "");
  if (signature.subarray(0, 2).toString() !== "ED") return "not a prehashed signature";
  if (!signature.subarray(2, 10).equals(published.subarray(2, 10))) return "signed with another key";
  const hash = createHash("blake2b512").update(readFileSync(file)).digest();
  if (!verify(null, hash, key, signature.subarray(10))) return "the file does not match its signature";
  const trusted = comment.replace(/^trusted comment: /, "");
  if (!verify(null, Buffer.concat([signature.subarray(10), Buffer.from(trusted)]), key, base64(second))) {
    return "the trusted comment was changed";
  }
  if (!trusted.split("\t").includes(`version:${version}`)) return `not signed for version ${version} (${trusted})`;
  return null;
}

let failed = false;
for (const file of files) {
  const wrong = problem(file);
  if (wrong) failed = true;
  console.log(`${basename(file)}: ${wrong ?? "signature ok"}`);
}
process.exit(failed ? 1 : 0);
