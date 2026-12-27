import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ linkList: vi.fn(), linkFollow: vi.fn(async () => {}), remoteWaiting: vi.fn(async () => []) }));
const heard = vi.hoisted(() => ({}) as Record<string, (e: { payload: unknown }) => void>);
vi.mock("@/lib/api", async (original) => {
  const real = await original<typeof import("@/lib/api")>();
  return { ...real, api: { ...real.api, ...api } };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, cb: (e: { payload: unknown }) => void) => ((heard[name] = cb), () => {}) }));

import { followLinks, linkAsked, linkDropped, reloadLinks, useLinks } from "./store/links";
import "./store";

const pc = (id: string, name: string) => ({ id, name, address: "", device: `d-${id}`, pending: false });
const A = pc("00112233445566aa", "mac-studio");

beforeEach(() => {
  useLinks.setState({ computers: [A], outcomes: [] });
  linkAsked(A);
});

it("tells once that the other computer approved", async () => {
  await followLinks();
  heard.link({ payload: { pc: A.id, connected: true } });
  heard.link({ payload: { pc: A.id, connected: true } });
  expect(useLinks.getState().outcomes).toMatchObject([{ name: "mac-studio", linked: true }]);
});

it("tells of a refusal, but not of one given up here", async () => {
  api.linkList.mockResolvedValue([]);
  await reloadLinks();
  expect(useLinks.getState().outcomes).toMatchObject([{ name: "mac-studio", linked: false }]);
  useLinks.setState({ computers: [A], outcomes: [] });
  linkAsked(A);
  linkDropped(A.device);
  await reloadLinks();
  expect(useLinks.getState().outcomes).toEqual([]);
});
