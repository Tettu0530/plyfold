import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "./Markdown";

describe("Markdown incremental", () => {
  it("renders a growing text like the finished one, without the typing indicator", () => {
    const text = "First paragraph with *emphasis*.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```\n\nLast line still";
    const html = renderToStaticMarkup(<Markdown text={text} incremental />);
    expect(html).not.toContain("md-streaming");
    // Only the line breaks between top-level blocks differ, which a block layout does not show
    const tags = (s: string) => s.replace(/>\s+</g, "><");
    expect(tags(html)).toBe(tags(renderToStaticMarkup(<Markdown text={text} />)));
  });
});
