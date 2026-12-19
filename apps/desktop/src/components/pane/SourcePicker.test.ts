import { describe, expect, it } from "vitest";

import { sourcePrompt } from "./SourcePicker";

describe("sourcePrompt", () => {
  it("puts the title, the text and the link in the prompt, skipping what is empty", () => {
    expect(sourcePrompt({ id: "#42", title: "Crash on start", url: "https://example.com/42", body: " Steps \n" })).toBe(
      "Crash on start\n\nSteps\n\nhttps://example.com/42",
    );
    expect(sourcePrompt({ id: "7", title: "Plain", url: null, body: "" })).toBe("Plain");
  });
});
