import { expect, it } from "vitest";

import { cdPath, cdTarget } from "./cdPath";
import { markFor } from "./computerMark";

const MAC = "/Users/me/app";
const WIN = "C:\\code\\app";

it("takes a full path as it is", () => {
  expect(cdTarget("/srv/other", MAC)).toBe("/srv/other");
  expect(cdTarget(" /srv/other/ ", MAC)).toBe("/srv/other");
  expect(cdTarget("/", MAC)).toBe("/");
  expect(cdTarget("~/other", MAC)).toBe("~/other");
  expect(cdTarget("~", MAC)).toBe("~");
  expect(cdTarget("", MAC)).toBe("~");
});

it("takes a full Windows path as it is", () => {
  expect(cdTarget("D:\\work\\other", WIN)).toBe("D:\\work\\other");
  expect(cdTarget("D:/work/other/", WIN)).toBe("D:/work/other");
  expect(cdTarget("D:", WIN)).toBe("D:\\");
  expect(cdTarget("D:\\", WIN)).toBe("D:\\");
  expect(cdTarget("\\\\server\\share\\app", WIN)).toBe("\\\\server\\share\\app");
  expect(cdTarget("~\\other", WIN)).toBe("~\\other");
});

it("takes a path pasted in quotes or with escaped spaces", () => {
  expect(cdTarget('"/Users/me/My App"', MAC)).toBe("/Users/me/My App");
  expect(cdTarget("'/Users/me/My App/'", MAC)).toBe("/Users/me/My App");
  expect(cdTarget("/Users/me/My\\ App\\ \\(old\\)", MAC)).toBe("/Users/me/My App (old)");
  expect(cdTarget("/Users/me/My App", MAC)).toBe("/Users/me/My App");
  expect(cdTarget('"C:\\My App"', WIN)).toBe("C:\\My App");
  expect(cdTarget("C:\\code\\.config", WIN)).toBe("C:\\code\\.config");
});

it("looks for anything else from the session's folder", () => {
  expect(cdTarget("src/lib", MAC)).toBe("/Users/me/app/src/lib");
  expect(cdTarget("..", MAC)).toBe("/Users/me/app/..");
  expect(cdTarget("~backup", MAC)).toBe("/Users/me/app/~backup");
  expect(cdTarget("src", "/")).toBe("/src");
  expect(cdTarget("src\\.git", WIN)).toBe("C:\\code\\app/src\\.git");
  expect(cdTarget("..", "\\\\?\\C:\\code\\app")).toBe("C:\\code\\app/..");
});

it("leaves out the mark of a linked computer", () => {
  const root = markFor("00112233445566aa", "/srv/app");
  expect(cdTarget("src", root)).toBe("/srv/app/src");
  expect(cdTarget("/other", root)).toBe("/other");
});

it("keeps the slash at the end while a folder is being typed", () => {
  expect(cdPath("", MAC)).toBe("/Users/me/app/");
  expect(cdPath("/srv/", MAC)).toBe("/srv/");
  expect(cdPath("D:\\wo", WIN)).toBe("D:\\wo");
});
