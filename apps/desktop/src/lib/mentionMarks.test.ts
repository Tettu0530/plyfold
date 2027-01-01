import { expect, it } from "vitest";

import { sentMentions, writtenMentions } from "./mention";

const shown = (text: string, found: { start: number; end: number; skill: boolean }[]) =>
  found.map((m) => `${m.skill ? "skill " : ""}${text.slice(m.start, m.end)}`);
const sent = (text: string, ...paths: string[]) =>
  shown(
    text,
    sentMentions(
      text,
      paths.map((path) => ({ path })),
    ),
  );

it("finds each place a picked file or skill is named while writing", () => {
  const text = '@src/a.ts and @"my file.md" like @src/a.ts、then @go';
  const items = [
    { mention: "src/a.ts", preview: { path: "/repo/src/a.ts" } },
    { mention: "my file.md", preview: { path: "/repo/my file.md" } },
    { mention: "go", preview: { path: "/repo/.claude/skills/go/SKILL.md" } },
    { preview: { path: "/tmp/dropped.txt" } },
  ];
  expect(shown(text, writtenMentions(text, items))).toEqual(["@src/a.ts", "@src/a.ts", '@"my file.md"', "skill @go"]);
});

it("finds them in a sent message from the whole paths of its attachments", () => {
  expect(sent("Fix @src/a.ts please", "/repo/src/a.ts")).toEqual(["@src/a.ts"]);
  expect(sent("Fix @src/a.tsを直して", "/repo/src/a.ts")).toEqual(["@src/a.ts"]);
  expect(sent('See @"my file.md"', "/repo/my file.md")).toEqual(['@"my file.md"']);
  expect(sent("See @/etc/hosts and @../b.ts", "/etc/hosts", "/work/b.ts")).toEqual(["@/etc/hosts", "@../b.ts"]);
  expect(sent("See @src\\a.ts", "C:\\repo\\src\\a.ts")).toEqual(["@src\\a.ts"]);
  expect(sent("Use @go and @tools:go", "/x/skills/go/SKILL.md")).toEqual(["skill @go", "skill @tools:go"]);
});

it("leaves alone what only looks like one", () => {
  expect(sent("me@a.ts, @other.ts and @a.tsx", "/repo/src/a.ts")).toEqual([]);
  expect(sent("No mention of a.ts", "/repo/src/a.ts")).toEqual([]);
});
