import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AllowAllConfirm } from "./Inbox";

describe("AllowAllConfirm", () => {
  it("lists every request it will allow, with its session, before allowing them", () => {
    const targets = [
      { sessionId: "a", optionId: "once", permission: { permissionId: "p1", title: "", toolCall: { rawInput: { command: "npm test" } }, options: [] } },
      { sessionId: "b", optionId: "once", permission: { permissionId: "p2", title: "Run lint", toolCall: {}, options: [] } },
    ];
    const html = renderToStaticMarkup(<AllowAllConfirm targets={targets} titleOf={(id) => `session ${id}`} onConfirm={() => {}} onCancel={() => {}} />);
    expect(html).toContain("session a");
    expect(html).toContain("npm test");
    expect(html).toContain("session b");
    expect(html).toContain("Run lint");
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(html).toContain('role="alertdialog"');
  });
});
