// Remember, per profile, the last session's config options (model / effort / mode choices and values) and context size,
// so a new session draft can show the same controls before the agent starts. A local convenience only, so it lives in localStorage
import type { SessionDetails, SessionInfo } from "@/lib/types";

const KEY = "plyfold.infoCache.v1";

export type InfoCache = Record<string, SessionInfo>;

export function loadInfoCache(): InfoCache {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as InfoCache) : {};
  } catch {
    return {};
  }
}

export function saveInfoCache(cache: InfoCache) {
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // Works even if saving fails (the next draft just won't show options)
  }
}

/** What gets stored: config options and size only. Usage and progress are dropped */
export function snapshot(info: SessionInfo): SessionInfo {
  return {
    config: info.config,
    modes: info.modes,
    current_mode: info.current_mode,
    context_used: 0,
    context_size: info.context_size,
    cost: null,
    reported_model: null,
    last_turn: null,
    total: { input: 0, output: 0, cached_read: 0, cached_write: 0, thought: 0, total: 0 },
    live: null,
    commands: info.commands ?? [],
  };
}

/** Fast structural equality for cached SessionInfo snapshots (avoids JSON.stringify on every info event) */
export function sameSnapshot(a: SessionInfo | undefined, b: SessionInfo): boolean {
  if (!a) return false;
  if (a.current_mode !== b.current_mode || a.context_size !== b.context_size) return false;
  if (a.config.length !== b.config.length || a.modes.length !== b.modes.length) return false;
  const ac = a.commands ?? [];
  const bc = b.commands ?? [];
  if (ac.length !== bc.length) return false;
  for (let i = 0; i < a.config.length; i++) {
    const ao = a.config[i];
    const bo = b.config[i];
    if (ao.id !== bo.id || ao.category !== bo.category || ao.name !== bo.name || ao.current !== bo.current || ao.choices.length !== bo.choices.length) {
      return false;
    }
    for (let j = 0; j < ao.choices.length; j++) {
      if (ao.choices[j].value !== bo.choices[j].value || ao.choices[j].name !== bo.choices[j].name) return false;
    }
  }
  for (let i = 0; i < a.modes.length; i++) {
    if (a.modes[i].value !== b.modes[i].value || a.modes[i].name !== b.modes[i].name) return false;
  }
  for (let i = 0; i < ac.length; i++) {
    if (ac[i].name !== bc[i].name || ac[i].description !== bc[i].description) return false;
  }
  return true;
}

/** Overlay values chosen in the draft onto the remembered config options */
export function withChoices(info: SessionDetails, choices: Partial<Record<string, string>>): SessionDetails {
  return {
    ...info,
    config: info.config.map((o) => (choices[o.category] ? { ...o, current: choices[o.category]! } : o)),
    current_mode: choices.mode ?? info.current_mode,
  };
}
