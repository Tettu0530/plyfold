import { describe, expect, it } from "vitest";

import { previewsOfPrompt, resendable } from "./attachments";

describe("resendable", () => {
  it("reads an image referred to in the log before sending it again", async () => {
    const [preview] = previewsOfPrompt([{ type: "image", data: "AAAA", mimeType: "image/png" }], 7);
    expect(preview).toEqual({ kind: "image", name: "image", ref: { event: 7, index: 0 } });
    const reads: unknown[] = [];
    const [again] = await resendable([preview], async (ref) => {
      reads.push(ref);
      return "data:image/png;base64,AAAA";
    });
    expect(reads).toEqual([{ event: 7, index: 0 }]);
    expect(again.wire).toEqual({ kind: "image", data: "AAAA", mime: "image/png", name: "image" });
  });

  it("drops an image the log no longer has", async () => {
    const previews = previewsOfPrompt([{ type: "image", data: "AAAA" }], 7);
    expect(await resendable(previews, async () => null)).toEqual([]);
  });
});

describe("previewsOfPrompt", () => {
  it("falls back to raw path instead of throwing URIError on malformed file URIs", () => {
    const previews = previewsOfPrompt([
      { type: "resource_link", name: "100%done.txt", uri: "file:///tmp/100%done.txt" },
      { type: "image", data: "AAAA", mimeType: "image/png", uri: "file:///tmp/shot%ZZ.png" },
      { type: "resource_link", name: "メモ a.md", uri: "file:///Users/me/%E3%83%A1%E3%83%A2%20a.md" },
    ]);
    expect(previews).toEqual([
      { kind: "file", name: "100%done.txt", path: "/tmp/100%done.txt" },
      { kind: "image", name: "shot%ZZ.png", src: "data:image/png;base64,AAAA" },
      { kind: "file", name: "メモ a.md", path: "/Users/me/メモ a.md" },
    ]);
  });

  it("ignores null or undefined prompt blocks", () => {
    expect(previewsOfPrompt([null, undefined, { type: "resource_link", name: "a.txt" }])).toEqual([{ kind: "file", name: "a.txt" }]);
  });
});
