import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { currentLang } from "@/i18n";
import { ARTIFACT_LIBRARY_PANE } from "@/state/store";
import { ArtifactPaneView, isArtifactEditorUrl } from "./ArtifactPane";
import { buildHostHello, parseArtifactMessage, withPlyfoldParam } from "./artifactBridge";

describe("ArtifactPane", () => {
  it("renders the page for both library and detail views, with its actions left to the tab strip", () => {
    const libraryUrl = "http://127.0.0.1:4800/";
    const editorUrl = "http://127.0.0.1:4800/a/art_0123456789abc";
    const lang = currentLang();
    const escapeHtml = (s: string) => s.replace(/&/g, "&amp;");

    const libraryHtml = renderToStaticMarkup(
      <ArtifactPaneView index={0} id={ARTIFACT_LIBRARY_PANE} page={{ url: libraryUrl, libraryUrl, fromLibrary: true, anchor: "app:artifacts" }} focused />,
    );
    expect(libraryHtml).not.toContain("<input");
    expect(libraryHtml).toContain(`src="${escapeHtml(withPlyfoldParam(libraryUrl, lang))}"`);

    const editorHtml = renderToStaticMarkup(
      <ArtifactPaneView
        index={1}
        id="artifact:art_0123456789abc"
        page={{ url: editorUrl, libraryUrl, fromLibrary: false, anchor: "artifact:link" }}
        focused={false}
      />,
    );
    expect(editorHtml).not.toContain("<input");
    expect(editorHtml).toContain(`src="${escapeHtml(withPlyfoldParam(editorUrl, lang))}"`);
  });

  it("appends plyfold=1 and lang to iframe URLs while preserving existing query and hash", () => {
    expect(withPlyfoldParam("http://127.0.0.1:4800/")).toBe("http://127.0.0.1:4800/?plyfold=1");
    expect(withPlyfoldParam("http://127.0.0.1:4800/", "ja")).toBe("http://127.0.0.1:4800/?plyfold=1&lang=ja");
    expect(withPlyfoldParam("http://127.0.0.1:4800/", "zh")).toBe("http://127.0.0.1:4800/?plyfold=1&lang=zh-CN");
    expect(withPlyfoldParam("http://127.0.0.1:4800/", "es")).toBe("http://127.0.0.1:4800/?plyfold=1&lang=es");
    expect(withPlyfoldParam("http://127.0.0.1:4800/", "pt")).toBe("http://127.0.0.1:4800/?plyfold=1&lang=pt");
    expect(withPlyfoldParam("http://127.0.0.1:4800/", "fr")).toBe("http://127.0.0.1:4800/?plyfold=1&lang=fr");
    expect(withPlyfoldParam("http://127.0.0.1:4800/a/art_0123456789abc#slide-2", "en")).toBe(
      "http://127.0.0.1:4800/a/art_0123456789abc?plyfold=1&lang=en#slide-2",
    );
    expect(withPlyfoldParam("http://127.0.0.1:4800/a/art_0123456789abc?foo=bar", "ja")).toBe(
      "http://127.0.0.1:4800/a/art_0123456789abc?foo=bar&plyfold=1&lang=ja",
    );
    expect(withPlyfoldParam("not-a-url", "ja")).toBe("not-a-url");
  });

  it("parses and validates Open Artifact host and plyfold bridge messages", () => {
    expect(isArtifactEditorUrl("http://127.0.0.1:4800/a/art_0123456789abc")).toBe(true);
    expect(isArtifactEditorUrl("http://127.0.0.1:4800/")).toBe(false);

    expect(parseArtifactMessage({ openArtifacts: "home_hello" })).toEqual({ kind: "home_hello" });
    expect(parseArtifactMessage({ openArtifacts: "shell_hello", id: "art_0123456789abc", title: "Deck", plyfoldChrome: true })).toEqual({
      kind: "shell_hello",
      id: "art_0123456789abc",
      title: "Deck",
      plyfoldChrome: true,
    });
    expect(
      parseArtifactMessage({
        openArtifacts: "plyfold_state",
        id: "art_0123456789abc",
        title: "Sample",
        type: "page",
        pageReady: true,
        typeTitle: "Page",
        root: "/tmp/sample",
        bytes: 2048,
        pinned: true,
        readOnly: false,
        isTypeServer: false,
        canRename: true,
        canPin: true,
        canDuplicate: true,
        canDelete: true,
        canExport: true,
        canManageModels: true,
        shareOpen: false,
        shared: true,
        agentName: "Claude",
        working: true,
        saveState: "saving",
        hasHistory: true,
        historyReady: true,
        comments: { on: false, open: false, count: 2, unread: true, ready: true },
        actions: [{ id: "open_find", label: "Find", disabled: false }],
        owner: { session: "sess-1", harness: "plyfold", harnessTitle: "Plyfold", live: true },
        library: [{ id: "art_0123456789abc", title: "Sample", typeTitle: "Page" }],
        libraryTotal: 1,
      }),
    ).toEqual({
      kind: "plyfold_state",
      state: {
        id: "art_0123456789abc",
        title: "Sample",
        type: "page",
        pageReady: true,
        typeTitle: "Page",
        root: "/tmp/sample",
        bytes: 2048,
        pinned: true,
        readOnly: false,
        isTypeServer: false,
        canRename: true,
        canPin: true,
        canDuplicate: true,
        canDelete: true,
        canExport: true,
        canManageModels: true,
        shareOpen: false,
        shared: true,
        agentName: "Claude",
        working: true,
        saveState: "saving",
        hasHistory: true,
        historyReady: true,
        comments: { on: false, open: false, count: 2, unread: true, ready: true },
        actions: [{ id: "open_find", label: "Find", disabled: false }],
        owner: { session: "sess-1", harness: "plyfold", harnessTitle: "Plyfold", live: true },
        library: [{ id: "art_0123456789abc", title: "Sample", typeTitle: "Page" }],
        libraryTotal: 1,
      },
    });
    expect(parseArtifactMessage({ openArtifacts: "plyfold_state", id: "art_0123456789abc" })).toMatchObject({
      kind: "plyfold_state",
      state: { canManageModels: false },
    });
    expect(parseArtifactMessage({ openArtifacts: "plyfold_state", id: "../bad" })).toBeNull();

    expect(parseArtifactMessage({ openArtifacts: "open_artifact", id: "art_0123456789abc", title: "Notes" })).toEqual({
      kind: "open_artifact",
      id: "art_0123456789abc",
      title: "Notes",
    });
    expect(parseArtifactMessage({ openArtifacts: "open_artifact", id: "../escape" })).toBeNull();
    expect(parseArtifactMessage({ openArtifacts: "close" })).toEqual({ kind: "close" });
    expect(parseArtifactMessage({ openArtifacts: "open_external", url: "https://example.com" })).toEqual({
      kind: "open_external",
      url: "https://example.com",
    });
    expect(parseArtifactMessage({ openArtifacts: "open_external", url: "javascript:alert(1)" })).toBeNull();
    expect(parseArtifactMessage({ openArtifacts: "open_session", session: "s-1" })).toEqual({
      kind: "open_session",
      session: "s-1",
    });
    expect(parseArtifactMessage({ openArtifacts: "new_session", prompt: "Build a slide deck" })).toEqual({
      kind: "new_session",
      prompt: "Build a slide deck",
    });
    expect(parseArtifactMessage({ openArtifacts: "new_session" })).toEqual({
      kind: "new_session",
      prompt: "",
    });

    expect(buildHostHello(true, "light")).toMatchObject({
      openArtifacts: "host_hello",
      harness: "plyfold",
      theme: { scheme: "light" },
      caps: { toolbar: true, artifacts: true },
    });
  });
});
