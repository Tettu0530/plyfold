import { describe, expect, it } from "vitest";

import { activeMention, hasMention, insertMention, mentionAt, placeRecipient, removeMention, resolveFileHits } from "./Mention";
import { addressRange, recipientsRange } from "@/lib/sessionAddress";

describe("mentions", () => {
  it("only treats the full leading session address as a recipient", () => {
    expect(addressRange("  @reviewer Review the diff", "reviewer")).toEqual({ start: 2, end: 11 });
    expect(addressRange("@reviewer.ts Review this file", "reviewer")).toBeNull();
    expect(addressRange("Review @reviewer", "reviewer")).toBeNull();
  });
  it("reads several addresses at the start, and stops at one that is not a recipient", () => {
    const recipients = [
      { id: "a", address: "reviewer" },
      { id: "b", address: "docs" },
    ];
    const text = " @docs   @reviewer Check this @other";
    expect(recipientsRange(text, recipients)).toEqual({
      start: 1,
      end: 18,
      tokens: [
        { start: 1, end: 6, address: "docs" },
        { start: 9, end: 18, address: "reviewer" },
      ],
    });
    expect(recipientsRange("@reviewer.ts @docs hi", recipients)).toBeNull();
    expect(recipientsRange("@docs @docs hi", recipients)?.tokens).toHaveLength(1);
    expect(recipientsRange("Check @docs", recipients)).toBeNull();
  });

  it("puts a picked session's address at the front, after the ones already there", () => {
    // Typed in the middle of the message: the @query moves to the front
    expect(placeRecipient("Please ask @re", { start: 11 }, 14, 0, "reviewer")).toEqual({ text: "@reviewer Please ask ", caret: 21 });
    // Typed next to the addresses already there
    expect(placeRecipient("@docs @re", { start: 6 }, 9, 5, "reviewer")).toEqual({ text: "@docs @reviewer ", caret: 16 });
    // With the message already after it
    expect(placeRecipient("@docs @re Look", { start: 6 }, 9, 5, "reviewer")).toEqual({ text: "@docs @reviewer Look", caret: 16 });
    // First of all, with text after the caret
    expect(placeRecipient("@re check", { start: 0 }, 3, 0, "reviewer")).toEqual({ text: "@reviewer check", caret: 10 });
  });

  it("finds the @query right before the caret", () => {
    expect(mentionAt("fix @comp", 9)).toEqual({ start: 4, query: "comp" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    // Only at the start or after whitespace (not inside an email address)
    expect(mentionAt("me@example.com", 14)).toBeNull();
    // The caret has moved past the token
    expect(mentionAt("fix @comp now", 13)).toBeNull();
    // Japanese text before it still counts as a word boundary only with a space
    expect(mentionAt("これを @ma", 7)).toEqual({ start: 4, query: "ma" });
    // A quoted path is looked up while it is typed
    expect(mentionAt('see @"my do', 11)).toEqual({ start: 4, query: '"my do' });
  });

  it("offers nothing for a mention already picked, quoted or not", () => {
    const text = 'see @"my doc.md"';
    expect(activeMention(text, text.length, ["my doc.md"])).toBeNull();
    expect(activeMention("see @src/a.ts", 13, ["src/a.ts"])).toBeNull();
    // A path typed but not picked yet is still looked up (to attach it as typed)
    expect(activeMention(text, text.length, [])).toEqual({ start: 4, query: '"my doc.md"' });
  });

  it("replaces the token with the path and moves the caret after it", () => {
    const r = insertMention("look at @comp please", 8, 13, "src/Composer.tsx");
    expect(r.text).toBe("look at @src/Composer.tsx please");
    expect(r.caret).toBe("look at @src/Composer.tsx ".length);
    const end = insertMention("look at @comp", 8, 13, "src/Composer.tsx");
    expect(end.text).toBe("look at @src/Composer.tsx ");
    expect(end.caret).toBe(end.text.length);
  });

  it("keeps a quoted absolute path with spaces attached as one mention", () => {
    const path = "/tmp/project notes/file.txt";
    const input = `@"${path}"`;
    expect(mentionAt(input, input.length)).toEqual({ start: 0, query: `"${path}"` });
    const mention = insertMention("@tmp", 0, 4, path);
    expect(mention.text).toBe(`${input} `);
    expect(hasMention(mention.text, path)).toBe(true);
    expect(removeMention(`see ${mention.text}please`, path)).toBe("see please");
  });

  it("knows whether a path is still mentioned, as a whole token", () => {
    expect(hasMention("fix @src/a.ts now", "src/a.ts")).toBe(true);
    expect(hasMention("fix @src/a.ts", "src/a.ts")).toBe(true);
    // Partly deleted, or part of a longer path, no longer counts
    expect(hasMention("fix @src/a.t", "src/a.ts")).toBe(false);
    expect(hasMention("fix @src/a.tsx", "src/a.ts")).toBe(false);
    // Regex characters in paths are literal
    expect(hasMention("see @a+b(1).ts", "a+b(1).ts")).toBe(true);
  });

  it("removes every mention of a path and tidies the spaces", () => {
    expect(removeMention("look at @src/a.ts please", "src/a.ts")).toBe("look at please");
    expect(removeMention("@src/a.ts and @src/a.ts again", "src/a.ts")).toBe("and again");
    expect(removeMention("keep @src/a.tsx", "src/a.ts")).toBe("keep @src/a.tsx");
  });

  it("keeps previous hits for the same token while debouncing a refinement, but drops them across tokens or path modes", () => {
    const hits = [{ path: "src/Composer.tsx", abs: "/repo/src/Composer.tsx" }];
    const prev = { root: "/repo", tokenStart: 4, query: "co", hits };

    expect(resolveFileHits(prev, "/repo", 4, "co")).toEqual({ hits, fresh: true });
    // Refining the same token keeps previous hits (marked stale) to prevent popover flicker
    expect(resolveFileHits(prev, "/repo", 4, "comp")).toEqual({ hits, fresh: false });
    // Switching to an explicit path mode, a different @ token, or a different root clears stale hits
    expect(resolveFileHits(prev, "/repo", 4, "/etc")).toEqual({ hits: [], fresh: false });
    expect(resolveFileHits(prev, "/repo", 12, "comp")).toEqual({ hits: [], fresh: false });
    expect(resolveFileHits(prev, "/other", 4, "co")).toEqual({ hits: [], fresh: false });
    expect(resolveFileHits(null, "/repo", 4, "co")).toEqual({ hits: [], fresh: false });
  });
});
