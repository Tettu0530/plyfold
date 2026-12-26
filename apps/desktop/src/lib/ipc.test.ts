import { beforeEach, expect, test, vi } from "vitest";

const core = vi.hoisted(() => ({ invoke: vi.fn(() => Promise.resolve("ok")), listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: core.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: core.listen }));

async function load(pc?: { id: string; name: string }) {
  vi.resetModules();
  vi.stubGlobal("window", { __PLYFOLD_PC__: pc });
  return import("./ipc");
}

beforeEach(() => vi.clearAllMocks());

test("the main window asks its own app", async () => {
  const { invoke } = await load();
  await invoke("rename_session", { id: "a" });
  expect(core.invoke).toHaveBeenCalledWith("rename_session", { id: "a" });
});

test("a linked computer's window asks the computer over there, except for what belongs here", async () => {
  const { invoke, listen, Channel } = await load({ id: "p", name: "Studio" });
  await invoke("rename_session", { id: "a" });
  expect(core.invoke).toHaveBeenLastCalledWith("link_invoke", { cmd: "rename_session", args: { id: "a" } });
  const output = new Channel();
  await invoke("start_terminal", { session: "a", rows: 1, cols: 2, output });
  expect(core.invoke).toHaveBeenLastCalledWith("link_stream", { cmd: "start_terminal", args: { session: "a", rows: 1, cols: 2 }, output });
  await invoke("open_url", { url: "https://example.com" });
  expect(core.invoke).toHaveBeenLastCalledWith("open_url", { url: "https://example.com" });
  core.invoke.mockClear();
  await invoke("quit_now");
  expect(core.invoke).not.toHaveBeenCalled();
  await listen("quit-requested", () => {});
  expect(core.listen).not.toHaveBeenCalled();
  await listen("engine", () => {});
  expect(core.listen).toHaveBeenCalled();
});
