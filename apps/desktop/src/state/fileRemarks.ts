// Remarks queued from the file view (explain, review, fix), per session, until they are sent as one prompt.
// Kept on this device like diff comments, so a reload does not lose them.

import { useEffect } from "react";
import { create } from "zustand";

import type { DiffSide } from "@/lib/diffAnnotations";

export type RemarkIntent = "explain" | "review" | "fix";

export interface FileRemark {
  id: string;
  /** The file, relative to the session's folder */
  path: string;
  /** Lines, 1-based and inclusive */
  start: number;
  end: number;
  /** Set when the lines were picked in the file's change rather than its contents */
  side?: DiffSide;
  excerpt: string;
  intent: RemarkIntent;
  /** What the person added, if anything */
  note: string;
}

const keyOf = (sessionId: string) => `plyfold.fileRemarks.${sessionId}`;

function read(sessionId: string): FileRemark[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(keyOf(sessionId)) ?? "[]");
    if (Array.isArray(saved)) return saved as FileRemark[];
  } catch {
    /* The queue still works for this run without local storage */
  }
  return [];
}

function write(sessionId: string, remarks: FileRemark[]) {
  try {
    if (remarks.length) localStorage.setItem(keyOf(sessionId), JSON.stringify(remarks));
    else localStorage.removeItem(keyOf(sessionId));
  } catch {
    /* As above */
  }
}

interface RemarksState {
  bySession: Record<string, FileRemark[]>;
}

const useRemarkStore = create<RemarksState>(() => ({ bySession: {} }));

const EMPTY: FileRemark[] = [];

/** The remarks queued for a session, read from this device the first time they are asked for */
export function useFileRemarks(sessionId: string | undefined): FileRemark[] {
  useEffect(() => {
    if (sessionId) loadFileRemarks(sessionId);
  }, [sessionId]);
  return useRemarkStore((s) => (sessionId ? (s.bySession[sessionId] ?? EMPTY) : EMPTY));
}

/** The remarks queued for a session, outside React */
export const fileRemarksOf = (sessionId: string): FileRemark[] => useRemarkStore.getState().bySession[sessionId] ?? read(sessionId);

function loadFileRemarks(sessionId: string) {
  if (useRemarkStore.getState().bySession[sessionId]) return;
  const saved = read(sessionId);
  useRemarkStore.setState((s) => ({ bySession: { ...s.bySession, [sessionId]: saved } }));
}

function change(sessionId: string, next: (remarks: FileRemark[]) => FileRemark[]) {
  const updated = next(fileRemarksOf(sessionId));
  write(sessionId, updated);
  useRemarkStore.setState((s) => ({ bySession: { ...s.bySession, [sessionId]: updated } }));
}

export function addFileRemark(sessionId: string, remark: Omit<FileRemark, "id">): string {
  const id = crypto.randomUUID();
  change(sessionId, (list) => [...list, { ...remark, id }]);
  return id;
}

export function setFileRemarkNote(sessionId: string, id: string, note: string) {
  change(sessionId, (list) => list.map((r) => (r.id === id ? { ...r, note } : r)));
}

export function removeFileRemark(sessionId: string, id: string) {
  change(sessionId, (list) => list.filter((r) => r.id !== id));
}

/** Drop the given remarks (the ones just sent); others queued meanwhile stay */
export function removeFileRemarks(sessionId: string, ids: readonly string[]) {
  const sent = new Set(ids);
  change(sessionId, (list) => list.filter((r) => !sent.has(r.id)));
}
