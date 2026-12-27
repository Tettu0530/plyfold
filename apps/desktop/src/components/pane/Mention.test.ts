import { describe, expect, it } from "vitest";

import { resolveFileHits } from "./Mention";
import {
  profileThere,
  addressRange,
  profileAddresses,
  profileInstruction,
  profilePrompt,
  recipientMentions,
  recipientsRange,
  writtenMessage,
} from "@/lib/sessionAddress";
import { activeMention, hasMention, insertMention, mentionAt, placeRecipient, removeMention } from "@/lib/mention";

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

  it("puts a picked session's address where it was typed", () => {
    expect(placeRecipient("Please ask @re", { start: 11 }, 14, "reviewer")).toEqual({ text: "Please ask @reviewer ", caret: 21 });
    expect(placeRecipient("@docs @re Look", { start: 6 }, 9, "reviewer")).toEqual({ text: "@docs @reviewer Look", caret: 15 });
    expect(placeRecipient("@re check", { start: 0 }, 3, "reviewer")).toEqual({ text: "@reviewer check", caret: 9 });
  });

  it("gives each profile an address, by name when titles are the same", () => {
    const profiles = [
      { name: "codex", title: "Codex" },
      { name: "work-a", title: "My work" },
      { name: "work-b", title: "My work" },
    ];
    expect(profileAddresses(profiles, (p) => p.title).map((p) => p.address)).toEqual(["Codex", "work-a", "work-b"]);
  });

  it("keeps the profiles that lead a message in what the agent is told, and takes the sessions off", () => {
    const recipients = [
      { id: "s2", address: "docs" },
      { id: "profile:codex", address: "Codex" },
    ];
    expect(profileInstruction("@docs @Codex Check this", recipients, "Check this")).toBe("@Codex Check this");
    expect(profileInstruction("Have @Codex check this", recipients, "Have @Codex check this")).toBe("Have @Codex check this");
  });

  it("reads a queued message back as it was written", () => {
    const task =
      'Plyfold profile handoff. The user selected these profiles: [{"address":"a]. b","name":"codex"}]. Use the delegate tool from plyfold-mailbox once.\n\nUser instruction:\n@Codex Fix it\n\nThanks';
    const there = task.replace('"address"', '"computer":"00112233445566aa.x_y-z","address"');
    expect(profilePrompt(there)?.profiles[0].id).toBe("profile:pc-00112233445566aa!codex");
    expect(profilePrompt(task)).toEqual({ profiles: [{ id: "profile:codex", address: "a]. b" }], text: "@Codex Fix it\n\nThanks" });
    const handoff = (text: string) =>
      `Plyfold session handoff. The user selected this recipient: {"id":"s2","title":"Docs","agent":"claude"}. Use the send_message tool from plyfold-mailbox.\n\nUser instruction:\n${text}`;
    const recipients = [{ id: "s2", address: "Docs" }];
    expect(writtenMessage(handoff("Check this"))).toEqual({ text: "@Docs Check this", recipients });
    expect(writtenMessage(handoff("Ask @Docs to check"))).toEqual({ text: "Ask @Docs to check", recipients });
    expect(writtenMessage("Plyfold profile handoff. hello")).toEqual({ text: "Plyfold profile handoff. hello", recipients: [] });
  });

  it("finds recipients mentioned anywhere, and where the leading ones end", () => {
    const recipients = [
      { id: "a", address: "docs" },
      { id: "b", address: "reviewer" },
    ];
    const both = recipientMentions("@docs please ask @reviewer, then report", recipients);
    expect(both?.tokens.map((t) => t.address)).toEqual(["docs", "reviewer"]);
    expect(both?.leadEnd).toBe(5);
    expect(both?.all).toBe(true);
    const middle = recipientMentions("Ask @reviewer about it", recipients);
    expect(middle?.leadEnd).toBe(0);
    expect(middle?.all).toBe(false);
    // Not inside another word or a longer address
    expect(recipientMentions("mail x@docs or @docs-old", recipients)).toBeNull();
  });

  it("takes an address written without spaces around it, as Japanese is", () => {
    const codex = [{ id: "profile:codex", address: "Codex" }];
    expect(recipientMentions("@Codexにテストを頼んで", codex)?.tokens).toEqual([{ start: 0, end: 6, id: "profile:codex", address: "Codex" }]);
    // Nothing is cut off the front, so the sentence still reads
    expect(recipientMentions("@Codexにテストを頼んで", codex)?.leadEnd).toBe(0);
    expect(recipientMentions("テストは@Codexで", codex)?.all).toBe(true);
    expect(recipientMentions("@Codex-workに", codex)).toBeNull();
    const both = [...codex, { id: "s1", address: "Codexの調査" }];
    expect(recipientMentions("@Codexの調査に聞いて", both)?.tokens.map((t) => t.address)).toEqual(["Codexの調査"]);

    expect(mentionAt("テストは@co", 7)).toEqual({ start: 4, query: "co" });
    expect(mentionAt("mail x@co", 9)).toBeNull();
    expect(activeMention("@Codexに", 7, [], ["Codex"])).toBeNull();
    expect(activeMention("@Codex-w", 8, [], ["Codex"])).toEqual({ start: 0, query: "Codex-w" });
    expect(hasMention("これは@src/a.tsを見て", "src/a.ts")).toBe(true);
    expect(hasMention("@src/a.tsx", "src/a.ts")).toBe(false);
    expect(removeMention("これは@src/a.tsを見て", "src/a.ts")).toBe("これはを見て");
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
    // A quoted path closed by hand is finished too, so the list does not come back
    expect(activeMention(text, text.length, [])).toBeNull();
    expect(activeMention('see @"a ""b"" c"', 16, [])).toBeNull();
    // Still being typed: no closing quote yet, or the quote is an escaped pair
    expect(activeMention('see @"my do', 11, [])).toEqual({ start: 4, query: '"my do' });
    expect(activeMention('see @"a ""', 10, [])).toEqual({ start: 4, query: '"a ""' });
    // Text typed straight after a picked path (no space, as Japanese often is) does not reopen it
    expect(activeMention("@src/a.tsを見て", 12, ["src/a.ts"])).toBeNull();
    // A picked folder is still browsed below
    expect(activeMention("@src/comp", 9, ["src/"])).toEqual({ start: 0, query: "src/comp" });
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

describe("naming only a computer", () => {
  const there = [
    { name: "pc-00112233445566aa!work", agent: "claude" },
    { name: "pc-00112233445566aa!codex", agent: "codex" },
    { name: "pc-00112233445566aa!codex-2", agent: "codex" },
  ];
  it("takes the profile called the same, then the same agent, then the first", () => {
    expect(profileThere(there, { name: "codex-2", agent: "codex" })).toBe(there[2]);
    expect(profileThere(there, { name: "mine", agent: "codex" })).toBe(there[1]);
    expect(profileThere(there, { name: "gemini", agent: "gemini" })).toBe(there[0]);
    expect(profileThere(there, undefined)).toBe(there[0]);
  });
  it("keeps the computer apart from its profiles in the text", () => {
    const recipients = [
      { id: "profile:pc-00112233445566aa!codex", address: "mac-studio" },
      { id: "profile:pc-00112233445566aa!work", address: "mac-studio-Work" },
    ];
    expect(recipientMentions("@mac-studio と @mac-studio-Work に", recipients)?.tokens.map((t) => t.address)).toEqual(["mac-studio", "mac-studio-Work"]);
  });
});
