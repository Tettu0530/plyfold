import { describe, expect, it } from "vitest";

import { artifactIdOfUrl, artifactLibraryUrl, isArtifactId, localUrls, normalizeUrl, openArtifactLink } from "./urls";

describe("urls", () => {
  it("recognizes Open Artifact references and local editor links without reclassifying ordinary links", () => {
    const id = "art_0123456789abc";
    expect(isArtifactId(id)).toBe(true);
    expect(isArtifactId("art_short")).toBe(false);
    expect(openArtifactLink(`open-artifact://artifact/${id}`)).toBe("reference");
    expect(openArtifactLink(`http://127.0.0.1:4800/a/${id}`)).toBe("view");
    expect(openArtifactLink(`http://[::1]:4801/a/${id}/`)).toBe("view");
    expect(artifactIdOfUrl(`http://127.0.0.1:4800/a/${id}`)).toBe(id);
    expect(artifactIdOfUrl("http://127.0.0.1:4800/")).toBeNull();
    expect(artifactLibraryUrl(`http://127.0.0.1:4800/a/${id}`)).toBe("http://127.0.0.1:4800/");
    expect(artifactLibraryUrl("https://example.com/")).toBeNull();
    for (const href of [
      "open-artifact://type/slides",
      `open-artifact://artifact/${id}/../secret`,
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
});
