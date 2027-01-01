import { expect, it } from "vitest";

import { fromPath } from "./attachments";
import { matchSkills } from "./mention";

const skill = (name: string, description = "") => ({ name, description });

it("finds skills by the start of their name, then by what is in it or said of it", () => {
  const all = [skill("web-review", "Checks a page"), skill("review"), skill("acme:reviewer"), skill("ship", "After a review"), skill("other")];
  expect(matchSkills(all, "rev").map((s) => s.name)).toEqual(["review", "acme:reviewer", "web-review", "ship"]);
  expect(matchSkills(all, "acme:").map((s) => s.name)).toEqual(["acme:reviewer"]);
  // One or two letters are in nearly every description
  expect(matchSkills(all, "ch")).toEqual([]);
  expect(matchSkills(all, "", 2)).toHaveLength(2);
});

it("names a skill's chip by its folder", () => {
  expect(fromPath("/home/me/.claude/skills/ship/SKILL.md").preview.name).toBe("ship/SKILL.md");
  expect(fromPath("C:\\skills\\ship\\SKILL.md").preview.name).toBe("ship/SKILL.md");
  expect(fromPath("/repo/README.md").preview.name).toBe("README.md");
});
