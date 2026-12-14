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
