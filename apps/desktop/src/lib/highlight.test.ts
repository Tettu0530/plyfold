import { describe, expect, it } from "vitest";

import { CHUNK, highlightCode, langFor, langForPath, LineTokens } from "./highlight";

describe("langForPath", () => {
  it("finds a grammar by extension, alias or file name", () => {
    expect(langForPath("/repo/src/App.tsx")).toBe("tsx");
    expect(langForPath("/repo/src/lib/api.ts")).toBe("typescript");
    expect(langForPath("C:\\repo\\main.rs")).toBe("rust");
    expect(langForPath("/repo/.github/ci.YML")).toBe("yaml");
    expect(langForPath("/repo/Dockerfile")).toBe("docker");
    expect(langForPath("/repo/Makefile")).toBe("make");
  });

  it("has none for unknown or extension-less files", () => {
    expect(langForPath("/repo/LICENSE")).toBeNull();
    expect(langForPath("/repo/data.bin")).toBeNull();
    expect(langForPath("/repo/.gitignore")).toBeNull();
  });

  it("maps fence names", () => {
    expect(langFor("sh")).toBe("shellscript");
    expect(langFor("TS")).toBe("typescript");
    expect(langFor("rust")).toBe("rust");
    expect(langFor("nonsense")).toBeNull();
    expect(langFor(null)).toBeNull();
  });
});

describe("LineTokens", () => {
  it("carries a block comment across chunk boundaries like a whole-file pass", async () => {
    const lines = Array.from({ length: CHUNK * 2 + 10 }, (_, i) => `const v${i} = ${i};`);
    lines[CHUNK - 1] = "/* opens here";
    lines[CHUNK] = "still inside the comment";
    lines[CHUNK + 1] = "closes here */";
    const whole = await highlightCode(lines.join("\n"), "typescript");
    expect(whole).not.toBeNull();

    let changes = 0;
    const tokens = new LineTokens("typescript", lines, () => changes++);
    tokens.want(CHUNK + 5, CHUNK + 20);
    await new Promise<void>((resolve) => {
      const wait = () => (tokens.get(CHUNK + 5) ? resolve() : setTimeout(wait, 5));
      wait();
    });
    expect(changes).toBe(2);
    expect(tokens.get(CHUNK * 2 + 1)).toBeUndefined();
    for (const i of [CHUNK - 1, CHUNK, CHUNK + 1, CHUNK + 2]) expect(tokens.get(i)).toEqual(whole![i]);
    expect(tokens.get(CHUNK)![0].color).toBe(whole![CHUNK][0].color);
    expect(tokens.get(CHUNK)![0].color).toContain("--syntax-token-comment");
  });

  it("does nothing for a language it cannot load", async () => {
    expect(await highlightCode("x", "nonsense")).toBeNull();
  });
});
