import { describe, expect, it } from "vitest";

import { BYTE_KINDS, extOf, fileKindOf, findableKind, mimeOf } from "./fileKind";

describe("fileKindOf", () => {
  it("decides how a file is shown by its extension", () => {
    expect(fileKindOf("/r/a.png")).toBe("image");
    expect(fileKindOf("/r/logo.SVG")).toBe("svg");
    expect(fileKindOf("/r/spec.pdf")).toBe("pdf");
    expect(fileKindOf("/r/demo.mov")).toBe("video");
    expect(fileKindOf("/r/voice.m4a")).toBe("audio");
    expect(fileKindOf("/r/data.csv")).toBe("table");
    expect(fileKindOf("/r/data.TSV")).toBe("table");
    expect(fileKindOf("/r/README.md")).toBe("markdown");
    expect(fileKindOf("/r/plan.docx")).toBe("office");
    expect(fileKindOf("/r/sheet.xlsx")).toBe("office");
    expect(fileKindOf("/r/deck.pptx")).toBe("office");
    expect(fileKindOf("/r/bundle.zip")).toBe("binary");
    expect(fileKindOf("/r/font.woff2")).toBe("binary");
  });

  it("reads unknown and extensionless files as text", () => {
    expect(fileKindOf("/r/main.rs")).toBe("text");
    expect(fileKindOf("/r/Makefile")).toBe("text");
    expect(fileKindOf("/r/.gitignore")).toBe("text");
    expect(fileKindOf("C:\\r\\notes.txt")).toBe("text");
  });

  it("takes the extension from the file name only", () => {
    expect(extOf("/r/some.dir/file")).toBe("");
    expect(extOf("/r/archive.tar.gz")).toBe("gz");
    expect(extOf(".env")).toBe("");
  });

  it("reads byte kinds as bytes and finds only in text", () => {
    expect([...BYTE_KINDS].sort()).toEqual(["audio", "pdf", "svg", "video"]);
    expect(mimeOf("a.svg")).toBe("image/svg+xml");
    expect(mimeOf("a.mp4")).toBe("video/mp4");
    expect(mimeOf("a.unknown")).toBe("application/octet-stream");
    expect(findableKind("text")).toBe(true);
    expect(findableKind("pdf")).toBe(false);
  });
});
