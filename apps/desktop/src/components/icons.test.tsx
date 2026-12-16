import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t } from "@/i18n";
import { isAsking } from "@/state/store";
import { StatusIcon, statusLabelKey } from "./icons";

it("uses the shared spinner for starting and working sessions and a still clock when resting", () => {
  expect(renderToStaticMarkup(<StatusIcon status="starting" />)).toContain('class="spinner ');
  expect(renderToStaticMarkup(<StatusIcon status="working" />)).toContain('class="spinner ');
  const resting = renderToStaticMarkup(<StatusIcon status="working" resting />);
  expect(resting).toContain("lucide-clock");
  expect(resting).not.toContain('class="spinner ');
});

describe("StatusIcon and statusLabelKey for question waits", () => {
  it("distinguishes question waits from permission waits in statusLabelKey", () => {
    expect(statusLabelKey("awaiting_permission")).toBe("status.awaitingPermission");
    expect(statusLabelKey("awaiting_permission", false, false)).toBe("status.awaitingPermission");
    expect(statusLabelKey("awaiting_permission", false, true)).toBe("status.awaitingAnswer");
    expect(statusLabelKey("working", false, true)).toBe("status.working");
    expect(statusLabelKey("working", true, true)).toBe("status.answering");
  });

  it("renders a question mark icon instead of a shield when awaiting_permission is caused by a question", () => {
    const permissionHtml = renderToStaticMarkup(<StatusIcon status="awaiting_permission" />);
    expect(permissionHtml).toContain("lucide-shield");
    expect(permissionHtml).not.toContain("lucide-circle-question-mark");
    expect(permissionHtml).toContain(`aria-label="${t("status.awaitingPermission")}"`);

    const questionHtml = renderToStaticMarkup(<StatusIcon status="awaiting_permission" asking />);
    expect(questionHtml).toContain("lucide-circle-question-mark");
    expect(questionHtml).not.toContain("lucide-shield");
    expect(questionHtml).toContain(`aria-label="${t("status.awaitingAnswer")}"`);
    expect(questionHtml).toContain("text-permission");
  });

  it("identifies asking sessions only when forms are pending without pending permissions", () => {
    const form = { id: "form-1", message: "Pick one", schema: { type: "object" as const, properties: {} } };
    const perm = { permissionId: "perm-1", title: "Run command", toolCall: {}, options: [] };
    expect(isAsking(undefined)).toBe(false);
    expect(isAsking({ forms: [], permissions: [] })).toBe(false);
    expect(isAsking({ forms: [form], permissions: [] })).toBe(true);
    expect(isAsking({ forms: [form], permissions: [perm] })).toBe(false);
    expect(isAsking({ forms: [], permissions: [perm] })).toBe(false);
  });
});
