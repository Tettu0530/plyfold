import { describe, expect, it } from "vitest";

import { joinFrontmatter, splitFrontmatter } from "./frontmatter";

describe("frontmatter", () => {
  it("splits the block at the top and joins it back unchanged", () => {
    const text = "---\ntitle: A\ntags: [x]\n---\n# Body\n";
    const s = splitFrontmatter(text);
    expect(s.frontmatter?.yaml).toBe("title: A\ntags: [x]\n");
    expect(s.body).toBe("# Body\n");
    expect(joinFrontmatter(s.frontmatter, s.body)).toBe(text);
  });

  it("keeps CRLF, empty blocks and the ... closing fence", () => {
    for (const text of ["---\r\na: 1\r\n---\r\nbody\r\n", "---\n---\nbody", "---\na: 1\n...\n", "---\na: 1\n---"]) {
      const s = splitFrontmatter(text);
      expect(s.frontmatter).not.toBeNull();
      expect(joinFrontmatter(s.frontmatter, s.body)).toBe(text);
    }
  });

  it("leaves text without a closed block at the top as body", () => {
    for (const text of ["# a\n---\nb\n---\n", "---\nnot closed\n", "", "--- x\n---\n", "text"]) {
      expect(splitFrontmatter(text)).toEqual({ frontmatter: null, body: text });
    }
  });

  it("adds the line break edited YAML lost", () => {
    const s = splitFrontmatter("---\na: 1\n---\nbody");
    expect(joinFrontmatter({ ...s.frontmatter!, yaml: "a: 2" }, s.body)).toBe("---\na: 2\n---\nbody");
  });
});
