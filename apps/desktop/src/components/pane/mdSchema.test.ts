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
