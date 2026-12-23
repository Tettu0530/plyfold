// A text file being edited in a session's file view: what was last read from disk, what the editor holds, saving after
// a pause in typing, and noticing changes made on disk meanwhile (usually by the session's agent).
import { useEffect, useMemo, useRef, useState } from "react";

import { touchedInTurn } from "@/lib/agentTouch";
import { api, inTauri } from "@/lib/api";
import { merge3 } from "@/lib/merge3";
import type { TextFile } from "@/lib/types";
import { useVisible } from "@/lib/visibility";
import { useStore } from "@/state/store";

/** How often the open file is checked for outside changes */
const POLL_MS = 1000;
/** Saved after this long without typing */
const SAVE_IDLE_MS = 1000;
/** How long "merged" stays shown */
const NOTICE_MS = 4000;
/** Larger files are not opened in the rich editor */
export const EDIT_MAX_BYTES = 600 * 1024;

/** The file on disk changed in a way that cannot be merged with the unsaved edits */
export interface Conflict {
  disk: string;
  hash: string;
}

export interface EditableDoc {
  /** As last read (size, truncated) */
  file: TextFile | null;
  error: string | null;
  /** The text the editors start from. Changes only on loads, merges and saves */
  text: string | null;
  /** Increments when the text was replaced from outside: editors take it up again */
  seq: number;
  /** The file can be changed here (read in full as text) */
  editable: boolean;
  /** The agent's current turn touches this file */
  agentEditing: boolean;
  /** Editing is held: not editable, the agent is on it, or a conflict waits for a choice */
  readOnly: boolean;
  /** The agent's change was just merged with the unsaved edits */
  merged: boolean;
  conflict: Conflict | null;
  saveError: string | null;
  /** The user changed the text; `read` gives it (called only when needed: it may be costly) */
  edit: (read: () => string) => void;
  /** Take the editor's text now (before switching editors) */
  flush: () => void;
  /** Save now if anything is unsaved (on blur) */
  saveNow: () => void;
  /** The editor's text now */
  current: () => string;
  /** Resolve a conflict with the version on disk, or by writing the editor's over it */
  takeDisk: () => void;
  overwrite: () => void;
}

interface Inner {
  /** What the disk held when last read or written */
  base: { text: string; hash: string } | null;
  text: string;
  read: (() => string) | null;
  /** Edits made, and how many of them are on disk */
  edits: number;
  savedEdits: number;
  /** A save or read is in flight */
  busy: boolean;
  /** Changes whenever what is known of the disk changes, so a hash asked for before is not trusted */
  gen: number;
  /** Hashes of what this editor wrote, so its own saves are not taken for outside changes */
  own: Set<string>;
  conflict: Conflict | null;
  agent: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const fresh = (): Inner => ({
  base: null,
  text: "",
  read: null,
  edits: 0,
  savedEdits: 0,
  busy: false,
  gen: 0,
  own: new Set(),
  conflict: null,
  agent: false,
  timer: null,
});

export function useEditableDoc(path: string, sessionId: string, base: string, enabled: boolean): EditableDoc {
  const visible = useVisible();
  const agentEditing = useStore((s) => {
    if (!enabled) return false;
    const v = s.sessions[sessionId];
    if (!v || !(v.transcript.inTurn || v.record.status === "working")) return false;
    return touchedInTurn(v.transcript.items, path, base);
  });
  const [file, setFile] = useState<TextFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const [merged, setMerged] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const inner = useRef<Inner>(fresh());

  const ops = useMemo(() => {
    const x = () => inner.current;
    const dirty = () => x().edits !== x().savedEdits;
    const current = () => {
      const s = x();
      if (s.read) {
        try {
          s.text = s.read();
        } catch {
          // The editor is gone: keep the text last taken from it
        }
      }
      return s.text;
    };
    const stopTimer = () => {
      const s = x();
      if (s.timer !== null) clearTimeout(s.timer);
      s.timer = null;
    };
    const schedule = () => {
      stopTimer();
      x().timer = setTimeout(() => void save(), SAVE_IDLE_MS);
    };
    /** Show `t` in the editors in place of what they hold */
    const replace = (t: string) => {
      const s = x();
      s.text = t;
      s.read = null;
      setText(t);
      setSeq((n) => n + 1);
    };
    const settle = (c: Conflict | null) => {
      x().conflict = c;
      setConflict(c);
    };

    async function load() {
      const s = x();
      let f: TextFile;
      try {
        f = await api.readTextFile(path);
      } catch (e) {
        setError(String(e));
        return;
      }
      setError(null);
      setFile(f);
      s.base = f.text !== null && !f.truncated && f.hash ? { text: f.text, hash: f.hash } : null;
      s.edits = s.savedEdits = 0;
      s.gen++;
      settle(null);
      replace(f.text ?? "");
    }

    /** Read the disk after it changed: take it, merge it with the unsaved edits, or stop on a conflict */
    async function outside() {
      const s = x();
      if (s.busy || !s.base) return;
      s.busy = true;
      let disk: TextFile;
      try {
        disk = await api.readTextFile(path);
      } catch {
        // Gone or unreadable for now: the next check tries again
        return;
      } finally {
        s.busy = false;
      }
      s.gen++;
      if (!s.base || disk.hash === s.base.hash || (s.conflict && s.conflict.hash === disk.hash)) return;
      if (disk.text === null || disk.truncated || !disk.hash) {
        // No longer something this editor can hold
        s.base = null;
        setFile(disk);
        replace(disk.text ?? "");
        return;
      }
      if (!dirty()) {
        s.base = { text: disk.text, hash: disk.hash };
        setFile(disk);
        settle(null);
        replace(disk.text);
        return;
      }
      const result = merge3(s.base.text, current(), disk.text);
      if (result === null) {
        stopTimer();
        settle({ disk: disk.text, hash: disk.hash });
        return;
      }
      s.base = { text: disk.text, hash: disk.hash };
      setFile(disk);
      settle(null);
      replace(result);
      setMerged(true);
      if (result === disk.text) s.savedEdits = s.edits;
      else schedule();
    }

    async function save() {
      stopTimer();
      const s = x();
      if (!s.base || s.busy || s.conflict || s.agent || !dirty()) return;
      const mine = current();
      const edits = s.edits;
      if (mine === s.base.text) {
        s.savedEdits = edits;
        return;
      }
      s.busy = true;
      let out;
      try {
        out = await api.writeTextFile(sessionId, path, mine, s.base.hash);
      } catch (e) {
        setSaveError(String(e));
        return;
      } finally {
        s.busy = false;
      }
      setSaveError(null);
      if (out.kind === "changed") {
        await outside();
        // Still unsaved and nothing to choose: try again (the disk may have been mid-change)
        if (dirty() && !s.conflict && !s.timer) schedule();
        return;
      }
      s.own.add(out.hash);
      s.base = { text: mine, hash: out.hash };
      s.gen++;
      s.savedEdits = edits;
      setText(mine);
      if (dirty()) schedule();
    }

    async function poll() {
      const s = x();
      if (s.busy || !s.base) return;
      const gen = s.gen;
      let hash: string | null;
      try {
        hash = await api.fileHash(path);
      } catch {
        return;
      }
      if (gen !== s.gen || s.busy || !s.base || hash === null) return;
      if (hash === s.base.hash || s.own.has(hash) || hash === s.conflict?.hash) return;
      await outside();
    }

    return {
      load,
      poll,
      save,
      current,
      stopTimer,
      edit(read: () => string) {
        const s = x();
        s.read = read;
        s.edits++;
        setMerged(false);
        if (!s.agent && !s.conflict) schedule();
      },
      flush() {
        const t = current();
        x().read = null;
        setText(t);
      },
      takeDisk() {
        const s = x();
        const c = s.conflict;
        if (!c) return;
        s.base = { text: c.disk, hash: c.hash };
        s.savedEdits = s.edits;
        settle(null);
        replace(c.disk);
      },
      overwrite() {
        const s = x();
        const c = s.conflict;
        if (!c) return;
        // Written over the version just seen; a newer change still stops it
        s.base = { text: c.disk, hash: c.hash };
        settle(null);
        void save();
      },
    };
  }, [path, sessionId]);

  // Read once it can be seen
  const loaded = useRef(false);
  useEffect(() => {
    if (!enabled || !inTauri || !visible || loaded.current) return;
    loaded.current = true;
    void ops.load();
  }, [ops, enabled, visible]);

  // Watch the file while it can be seen
  useEffect(() => {
    if (!enabled || !inTauri || !visible) return;
    void ops.poll();
    const timer = setInterval(() => void ops.poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [ops, enabled, visible]);

  // When the agent leaves the file, take up its changes and save what waited
  useEffect(() => {
    const s = inner.current;
    s.agent = agentEditing;
    if (agentEditing) {
      ops.stopTimer();
      return;
    }
    void ops.poll().then(() => {
      if (s.edits !== s.savedEdits) void ops.save();
    });
  }, [agentEditing, ops]);

  useEffect(() => {
    if (!merged) return;
    const timer = setTimeout(() => setMerged(false), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [merged]);

  // Closing the file saves what is unsaved
  useEffect(
    () => () => {
      ops.stopTimer();
      void ops.save();
    },
    [ops],
  );

  const editable = enabled && file !== null && file.text !== null && !file.truncated && !!file.hash;
  return {
    file,
    error,
    text,
    seq,
    editable,
    agentEditing,
    readOnly: !editable || agentEditing || conflict !== null,
    merged,
    conflict,
    saveError,
    edit: ops.edit,
    flush: ops.flush,
    saveNow: () => void ops.save(),
    current: ops.current,
    takeDisk: ops.takeDisk,
    overwrite: ops.overwrite,
  };
}
