import { describe, expect, it } from "vitest";

import { bindEditor, loadBody, saveBody, type MdNode } from "@/lib/mdBlocks";
import { mdCodec } from "./mdSchema";

const codec = mdCodec();

const GFM = `# Title

Some **bold**, *em*, \`code\`, ~~strike~~ and a [link](https://example.com "t").
A second line in the same paragraph.

## Lists

* one
* two
    * nested
* three

1) first
2) second

- [ ] todo
- [x] done
  - [ ] nested task

| Name | Value |
|:-----|------:|
| a    |     1 |
| b    |    22 |

\`\`\`ts
const x = 1;

console.log(x);
\`\`\`

~~~
tilde fence
~~~

> quote
> more
>
> > nested

![alt text](img/a.png "Title")

Text with ![inline](b.png) image and <https://auto.link>.

See [ref][r].

[r]: https://example.com/ref

---
Setext heading
==============

Last paragraph without a trailing newline`;

/** The nodes after the editor held them (a copy, as the editor would give back) */
const roundTrip = (body: string) => {
  const doc = loadBody(codec, body);
  const held: MdNode[] = JSON.parse(JSON.stringify(doc.nodes));
  return { doc, held };
};

describe("Markdown round trip", () => {
  it("saves common GFM unchanged when nothing was edited", () => {
    for (const body of [GFM, `${GFM}\n`, `${GFM}\n\n\n`, "\n\nleading blank lines\n", "", "just text"]) {
      const { doc, held } = roundTrip(body);
      expect(saveBody(codec, doc, held)).toBe(body);
    }
  });

  it("keeps every block of GFM in the editor's document", () => {
    const types = roundTrip(GFM).doc.nodes.map((n) => n.type);
    for (const t of ["heading", "paragraph", "bulletList", "orderedList", "taskList", "table", "codeBlock", "blockquote", "horizontalRule"]) {
      expect(types).toContain(t);
    }
    const code = roundTrip("```ts\nconst x = 1;\n```\n").doc.nodes[0] as { attrs?: { language?: string } };
    expect(code.attrs?.language).toBe("ts");
  });

  it("rewrites only the edited block, and keeps the others as written", () => {
    const { doc, held } = roundTrip(GFM);
    const i = held.findIndex((n) => n.type === "heading" && JSON.stringify(n).includes("Lists"));
    held[i] = { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Items" }] };
    const saved = saveBody(codec, doc, held);
    expect(saved).toBe(GFM.replace("## Lists", "## Items"));
  });

  it("adds and removes blocks without touching the rest", () => {
    const { doc, held } = roundTrip(GFM);
    const table = held.findIndex((n) => n.type === "table");
    held.splice(table, 1);
    held.splice(1, 0, { type: "paragraph", content: [{ type: "text", text: "Inserted" }] });
    const saved = saveBody(codec, doc, held);
    const tableSrc = GFM.slice(GFM.indexOf("| Name"), GFM.indexOf("```ts"));
    expect(saved).toBe(GFM.replace(tableSrc, "").replace("# Title\n\n", "# Title\n\nInserted\n\n"));
  });

  it("writes edited content that reads back the same", () => {
    const { doc, held } = roundTrip(GFM);
    held.push({ type: "paragraph", content: [{ type: "text", text: "End" }] });
    const saved = saveBody(codec, doc, held);
    expect(codec.parse(saved)).toEqual(codec.parse(`${GFM}\n\nEnd`));
    // Every block, serialized by the editor, reads back as the same block
    const all = roundTrip(GFM).doc.nodes;
    expect(codec.parse(codec.serialize(all)).map((n) => n.type)).toEqual(all.map((n) => n.type));
  });

  it("falls back to the editor's own document when it differs, still unchanged when unedited", () => {
    const doc = bindEditor(loadBody(codec, ""), [{ type: "paragraph" }]);
    expect(doc.blocks).toBeNull();
    expect(saveBody(codec, doc, [{ type: "paragraph" }])).toBe("");
    expect(saveBody(codec, doc, [{ type: "paragraph", content: [{ type: "text", text: "new" }] }])).toBe("new");
  });
});

/** A file written the way people write by hand: choices the serializer would not make itself */
const HAND = [
  "Setext title\n============\n\n",
  "* star bullets\n* with __underscored bold__\n\n\n",
  "1) paren list\n2) second\n\n",
  "The target paragraph.  \nWith a hard break.\n\n",
  "|  a  |   b |\n| :-: | --: |\n| 1   |   2 |\n\n",
  "> [!WARNING]\n> Keep this alert as written.\n\n",
  "    indented code\n\n",
  "Last line\n",
];

/** The nodes with the paragraph holding `marker` given new text */
function editParagraph(nodes: MdNode[], marker: string, text: string): MdNode[] {
  const held: MdNode[] = JSON.parse(JSON.stringify(nodes));
  const i = held.findIndex((n) => n.type === "paragraph" && JSON.stringify(n).includes(marker));
  expect(i).toBeGreaterThanOrEqual(0);
  held[i] = { type: "paragraph", content: [{ type: "text", text }] };
  return held;
}

describe("keeping the source", () => {
  it("reads a block followed by blank lines without an empty paragraph after it", () => {
    const doc = loadBody(codec, "Title\n=====\n\n| a |\n|---|\n| 1 |\n\n\n    code\n\nEnd\n");
    expect(doc.nodes.map((n) => n.type)).toEqual(["heading", "table", "codeBlock", "paragraph"]);
  });

  it("rewrites one edited block and keeps every other byte", () => {
    const body = HAND.join("");
    const doc = loadBody(codec, body);
    const saved = saveBody(codec, doc, editParagraph(doc.nodes, "target", "Edited."));
    expect(saved).toBe(HAND.map((b) => (b.startsWith("The target") ? "Edited.\n\n" : b)).join(""));
  });

  it("keeps CRLF line endings, and writes the edited block with them", () => {
    const body = HAND.join("").replace(/\n/g, "\r\n");
    const doc = loadBody(codec, body);
    expect(doc.eol).toBe("\r\n");
    expect(saveBody(codec, doc, JSON.parse(JSON.stringify(doc.nodes)))).toBe(body);
    const saved = saveBody(codec, doc, editParagraph(doc.nodes, "target", "Edited.\nTwo lines."));
    expect(saved).toBe(
      HAND.map((b) => (b.startsWith("The target") ? "Edited.\nTwo lines.\n\n" : b))
        .join("")
        .replace(/\n/g, "\r\n"),
    );
  });

  it("keeps mixed line endings block by block", () => {
    // Every other block uses CRLF; LF is the most common
    const parts = HAND.map((b, i) => (i % 2 === 1 ? b.replace(/\n/g, "\r\n") : b));
    const body = parts.join("");
    const doc = loadBody(codec, body);
    expect(saveBody(codec, doc, JSON.parse(JSON.stringify(doc.nodes)))).toBe(body);
    const saved = saveBody(codec, doc, editParagraph(doc.nodes, "target", "Edited."));
    const at = HAND.findIndex((b) => b.startsWith("The target"));
    // The edited block is new text: it gets the most common line ending
    expect(saved).toBe(parts.map((b, i) => (i === at ? "Edited.\n\n" : b)).join(""));
  });

  it("writes blocks that were moved or duplicated as their source", () => {
    const body = HAND.join("");
    const doc = loadBody(codec, body);
    const nodes: MdNode[] = JSON.parse(JSON.stringify(doc.nodes));
    const table = nodes.findIndex((n) => n.type === "table");
    const list = nodes.findIndex((n) => n.type === "orderedList");
    // The table goes up above the paren list, and the setext heading is copied
    const [moved] = nodes.splice(table, 1);
    nodes.splice(list, 0, moved);
    nodes.splice(1, 0, nodes[0]);
    const saved = saveBody(codec, doc, nodes);
    const [title, star, paren, target, tableSrc, ...rest] = HAND;
    expect(saved).toBe([title, title, star, tableSrc, paren, target, ...rest].join(""));
  });

  it("reads GitHub alerts as callouts and writes them back as alerts", () => {
    const doc = loadBody(codec, "> [!TIP]\n> Use *this*.\n>\n> Second.\n");
    expect(doc.nodes[0]).toMatchObject({ type: "callout", attrs: { kind: "TIP" } });
    const held: MdNode[] = JSON.parse(JSON.stringify(doc.nodes));
    (held[0].attrs as { kind: string }).kind = "CAUTION";
    expect(saveBody(codec, doc, held)).toBe("> [!CAUTION]\n> Use *this*.\n>\n> Second.\n");
    // A plain quote stays a quote
    expect(codec.serialize(codec.parse("> just a quote"))).toBe("> just a quote");
    expect(codec.parse("> [!NOTE] on the same line")[0].type).toBe("blockquote");
  });
});
