// The store, for the modules that make it up. They import it from here and not from store.ts, which imports them

import type { StoreApi } from "zustand";

import type { State } from "./types";

export let storeApi: StoreApi<State>;

/** Called once by store.ts while it creates the store */
export function connectStore(api: StoreApi<State>) {
  storeApi = api;
}
