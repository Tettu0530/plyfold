// The service worker of the phone's page (public/remote/sw.js): what opens when the computer is slow, asleep or updated
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const HOME = "https://mac.test";
const source = readFileSync("public/remote/sw.js", "utf8");
const page = (version: string) => `<script src="/assets/app-${version}.js"></script><link href="/assets/look.css">`;

/** What the computer answers with. `wait`: how long it takes */
let computer: { version: string; wait: number; up: boolean };
let files: Map<string, Response>;
let open: (path: string) => Promise<string>;

const cache = {
  match: async (key: string | Request) => files.get(urlOf(key))?.clone(),
  put: async (key: string | Request, answer: Response) => void files.set(urlOf(key), answer),
  delete: async (key: Request) => files.delete(key.url),
  keys: async () => [...files.keys()].map((url) => new Request(url)),
};
const urlOf = (key: string | Request) => new URL(typeof key === "string" ? key : key.url, HOME).href;
const kept = () => [...files.keys()].map((url) => new URL(url).pathname).sort();

beforeEach(() => {
  vi.useFakeTimers();
  computer = { version: "1", wait: 0, up: true };
  files = new Map();
  const on: Record<string, (event: unknown) => void> = {};
  const self = {
    registration: { scope: `${HOME}/` },
    location: { origin: HOME },
    addEventListener: (type: string, run: (event: unknown) => void) => (on[type] = run),
  };
  const answer = async (request: Request) => {
    const { version, wait, up } = computer;
    if (wait) await new Promise((done) => setTimeout(done, wait));
    if (!up) throw new TypeError("no answer");
    const path = new URL(request.url).pathname;
    return new Response(path === "/" ? page(version) : path);
  };
  new Function("self", "caches", "fetch", source)(self, { open: async () => cache }, answer);
  open = async (path) => {
    let given: Promise<Response> | undefined;
    on.fetch({ request: new Request(HOME + path), respondWith: (r: Promise<Response>) => (given = r) });
    return (await given!).text();
  };
});
afterEach(() => vi.useRealTimers());

const load = async () => {
  await open("/");
  await open(`/assets/app-${computer.version}.js`);
  await open("/assets/look.css");
};

it("opens as it last was when the computer is asleep", async () => {
  await load();
  computer.up = false;
  expect(await open("/")).toBe(page("1"));
  expect(await open("/assets/app-1.js")).toBe("/assets/app-1.js");
});

it("drops the files of the version before", async () => {
  await load();
  computer.version = "2";
  expect(await open("/")).toBe(page("2"));
  expect(kept()).toEqual(["/", "/assets/look.css"]);
});

it("does not wait for a slow computer, and has the new version whole for the next time", async () => {
  await load();
  computer = { version: "2", wait: 5000, up: true };
  const shown = open("/");
  await vi.advanceTimersByTimeAsync(1000);
  expect(await shown).toBe(page("1"));
  // The one on the screen still has its files while the new ones come
  await vi.advanceTimersByTimeAsync(12000);
  expect(kept()).toEqual(["/", "/assets/app-1.js", "/assets/app-2.js", "/assets/look.css"]);
  computer.up = false;
  const next = open("/");
  await vi.advanceTimersByTimeAsync(6000);
  expect(await next).toBe(page("2"));
});

it("keeps the last version when the new one does not come whole", async () => {
  await load();
  computer = { version: "2", wait: 2000, up: true };
  const shown = open("/");
  await vi.advanceTimersByTimeAsync(1500);
  expect(await shown).toBe(page("1"));
  computer.up = false;
  await vi.advanceTimersByTimeAsync(9000);
  const next = open("/");
  await vi.advanceTimersByTimeAsync(3000);
  expect(await next).toBe(page("1"));
});

it("waits when there is nothing kept", async () => {
  computer.wait = 4000;
  const shown = open("/");
  await vi.advanceTimersByTimeAsync(4000);
  expect(await shown).toBe(page("1"));
});
