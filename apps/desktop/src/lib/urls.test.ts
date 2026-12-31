import { describe, expect, it } from "vitest";

import {
  artifactIdOfUrl,
  artifactLibraryUrl,
  fileNameOf,
  isArtifactId,
  isClaudeArtifactLink,
  localUrls,
  normalizeUrl,
  openArtifactLink,
  parentDirOf,
  parseFileLink,
  resolveRelativeFileLink,
} from "./urls";

describe("urls", () => {
  it("identifies hosted Claude artifact links by origin and path", () => {
    const id = "00000000-0000-4000-a000-000000000001";
    for (const path of ["code/artifact", "public/artifacts", "artifacts"]) {
      expect(isClaudeArtifactLink(`https://claude.ai/${path}/${id}?view=1#content`)).toBe(true);
    }
    for (const url of [
      `https://claude.ai.example.com/code/artifact/${id}`,
      `https://user@claude.ai/code/artifact/${id}`,
      `http://claude.ai/code/artifact/${id}`,
      `https://claude.ai:8443/code/artifact/${id}`,
      `https://claude.ai/chat/${id}`,
      `https://claude.ai/code/artifact/${id}/another-page`,
      "https://claude.ai/code/artifacts",
    ]) {
      expect(isClaudeArtifactLink(url)).toBe(false);
    }
  });

  it("recognizes Open Artifact references and local editor links without reclassifying ordinary links", () => {
    const id = "art_0123456789abc";
    expect(isArtifactId(id)).toBe(true);
    expect(isArtifactId("art_short")).toBe(false);
    expect(openArtifactLink(`open-artifacts://artifact/${id}`)).toBe("reference");
    expect(openArtifactLink(`open-artifact://artifact/${id}`)).toBe("reference");
    expect(openArtifactLink(`http://127.0.0.1:4800/a/${id}`)).toBe("view");
    expect(openArtifactLink(`http://[::1]:4801/a/${id}/`)).toBe("view");
    expect(artifactIdOfUrl(`http://127.0.0.1:4800/a/${id}`)).toBe(id);
    expect(artifactIdOfUrl("http://127.0.0.1:4800/")).toBeNull();
    expect(artifactLibraryUrl(`http://127.0.0.1:4800/a/${id}`)).toBe("http://127.0.0.1:4800/");
    expect(artifactLibraryUrl("https://example.com/")).toBeNull();
    for (const href of [
      "open-artifacts://type/slides",
      `open-artifacts://artifact/${id}/../secret`,
      `http://user@localhost:4800/a/${id}`,
      `http://localhost.example:4800/a/${id}`,
      `https://example.com/a/${id}`,
      "http://localhost:4800/",
    ]) {
      expect(openArtifactLink(href)).toBeNull();
    }
  });

  it("finds local addresses in coloured dev server output", () => {
    const vite = "\x1b[32m  ➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\n  ➜  Network: use --host to expose";
    expect(localUrls(vite)).toEqual(["http://localhost:5173/"]);
    expect(localUrls("Listening on http://0.0.0.0:3000. Also http://127.0.0.1:8080/api, http://localhost:3000")).toEqual([
      "http://localhost:3000",
      "http://127.0.0.1:8080/api",
    ]);
    expect(localUrls("see https://example.com")).toEqual([]);
  });

  it("normalizes typed addresses", () => {
    expect(normalizeUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(normalizeUrl("claude.ai/new")).toBe("https://claude.ai/new");
    expect(normalizeUrl("127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
    expect(normalizeUrl("192.168.1.5:3000")).toBe("http://192.168.1.5:3000/");
    expect(normalizeUrl("app.localhost:3000")).toBe("http://app.localhost:3000/");
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeUrl("  ")).toBeNull();
  });

  it("parses local file:// links with optional line anchors", () => {
    expect(parseFileLink("file:///Users/me/My%20Docs/readme.md")).toEqual({ path: "/Users/me/My Docs/readme.md" });
    expect(parseFileLink("file://localhost/Users/me/app.ts#L42")).toEqual({ path: "/Users/me/app.ts", line: 42 });
    expect(parseFileLink("file:///Users/me/app.ts#L10-L20")).toEqual({ path: "/Users/me/app.ts", line: 10, endLine: 20 });
    expect(parseFileLink("file:///Users/me/app.ts#L20-10")).toEqual({ path: "/Users/me/app.ts", line: 10, endLine: 20 });
    expect(parseFileLink("file:///Users/me/app.ts#L15-L15")).toEqual({ path: "/Users/me/app.ts", line: 15 });
    expect(parseFileLink("file:///C:/Users/me/notes.md#L3")).toEqual({ path: "C:/Users/me/notes.md", line: 3 });
    expect(parseFileLink("file://remote.example/share/a.txt")).toBeNull();
    expect(parseFileLink("file:////remote.example/share/a.txt")).toBeNull();
    expect(parseFileLink("file:///%5C%5Cremote.example/share/a.txt")).toBeNull();
    expect(resolveRelativeFileLink("C:/work", "%2F%2Fremote.example/share/a.txt")).toBeNull();
    expect(resolveRelativeFileLink("C:/work", "/%5Cremote.example/share/a.txt")).toBeNull();
    expect(parseFileLink("https://example.com/a.md")).toBeNull();
    expect(parseFileLink(undefined)).toBeNull();
  });

  it("resolves relative file links and extracts basename/parent dir", () => {
    expect(resolveRelativeFileLink("/repo/docs", "./guide.md#L5-L9")).toEqual({ path: "/repo/docs/guide.md", line: 5, endLine: 9 });
    expect(resolveRelativeFileLink("/repo/docs", "../README.md")).toEqual({ path: "/repo/README.md" });
    expect(resolveRelativeFileLink("C:\\repo\\docs", "..\\README.md")).toEqual({ path: "C:\\repo\\README.md" });
    expect(resolveRelativeFileLink("/repo/docs", "#heading")).toBeNull();
    expect(resolveRelativeFileLink("/repo/docs", "https://example.com")).toBeNull();
    expect(fileNameOf("/Users/me/docs/README.md")).toBe("README.md");
    expect(fileNameOf("C:\\Users\\me\\notes.md")).toBe("notes.md");
    expect(parentDirOf("/Users/me/docs/README.md")).toBe("/Users/me/docs");
    expect(parentDirOf("/README.md")).toBe("/");
    expect(parentDirOf("C:\\notes.md")).toBe("C:\\");
    expect(parentDirOf("notes.md")).toBeUndefined();
  });
});
