// Prompt attachments (images, files): the wire format (same as the engine's Attachment) and the preview shown in the UI

import { besides, computerOf } from "@/lib/computerMark";
import { baseName, isImagePath } from "./paths";

/** Shape sent to the engine (Attachment in crates/plyfold-core/src/attach.rs) */
export type AttachmentWire = { kind: "image"; data: string; mime: string; name: string | null } | { kind: "file"; path: string };

/** Preview shown in the UI. Images are shown as thumbnails via src (a data: URL) */
export interface AttachmentPreview {
  kind: "image" | "file";
  name: string;
  src?: string;
  /** Path of a dropped file (used when resending) */
  path?: string;
  /**
   * An image sent earlier, by where it is in the log: block `index` of the prompt in event `event`. A restored
   * transcript holds this instead of the image itself, which is read when shown (a screenshot is half a megabyte)
   */
  ref?: ImageRef;
}

export interface ImageRef {
  /** The session whose log it is in: says which computer to ask */
  session?: string;
  event: number;
  index: number;
}

export interface Attached {
  /** Key for rendering lists */
  key: string;
  wire: AttachmentWire;
  preview: AttachmentPreview;
  /**
   * Set when the file was added with an @-mention: the path written as "@path" in the text. Such a chip goes away
   * when the "@path" is deleted from the text, and removing the chip deletes the "@path" (other chips are independent)
   */
  mention?: string;
}

let seq = 0;

/** Read a pasted image (a file from the clipboard) */
export function readImage(file: File): Promise<Attached> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => {
      const url = String(r.result);
      const data = url.slice(url.indexOf(",") + 1);
      const name = file.name || "image.png";
      resolve({ key: `a${++seq}`, wire: { kind: "image", data, mime: file.type || "image/png", name }, preview: { kind: "image", name, src: url } });
    };
    r.readAsDataURL(file);
  });
}

/** What a file is called in its chip. Every skill's file has the same name, so its folder is told with it */
const chipName = (path: string) => /([^/\\]+[/\\]SKILL\.md)$/.exec(path)?.[1].replace("\\", "/") ?? baseName(path);

/** A dropped file. Image files show only their name, since previews can't be loaded from Tauri assets */
export function fromPath(path: string): Attached {
  return { key: `a${++seq}`, wire: { kind: "file", path }, preview: { kind: isImagePath(path) ? "image" : "file", name: chipName(path), path } };
}

/** An attachment kept without its preview (a queued task) */
export function fromWire(wire: AttachmentWire): Attached {
  if (wire.kind === "file") return fromPath(wire.path);
  const preview: AttachmentPreview = { kind: "image", name: wire.name ?? "image", src: `data:${wire.mime};base64,${wire.data}` };
  return { key: `a${++seq}`, wire, preview };
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Rebuild previews from sent session/prompt blocks (when rebuilding a conversation from the log) */
/** Previews of a prompt's attachments. With the log `event` the prompt came from, images are referred to, not copied */
export function previewsOfPrompt(blocks: unknown[], event?: number, session?: string): AttachmentPreview[] {
  const out: AttachmentPreview[] = [];
  for (const [index, b] of blocks.entries()) {
    const o = b as { type?: string; data?: string; mimeType?: string; uri?: string; name?: string } | null | undefined;
    const path = o?.uri?.startsWith("file://") ? besides(session, safeDecodeUriPath(o.uri.slice("file://".length))) : undefined;
    if (o?.type === "image" && typeof o.data === "string") {
      const name = path ? baseName(path) : "image";
      out.push(
        event !== undefined
          ? { kind: "image", name, ref: { event, index, ...(computerOf(session) && { session }) } }
          : { kind: "image", name, src: `data:${o.mimeType ?? "image/png"};base64,${o.data}` },
      );
    } else if (o?.type === "resource_link" && typeof o.name === "string") {
      out.push({ kind: isImagePath(o.name) ? "image" : "file", name: o.name, ...(path ? { path } : {}) });
    }
  }
  return out;
}

/**
 * Turn previews of a sent message back into resendable attachments (images from the data: URL, or read from the log
 * when referred to; files from the path; dropped if none of these exists)
 */
export async function resendable(previews: AttachmentPreview[], readRef: (ref: ImageRef) => Promise<string | null>): Promise<Attached[]> {
  const out: Attached[] = [];
  for (const p of previews) {
    const src = p.src ?? (p.ref ? await readRef(p.ref) : null);
    if (src?.startsWith("data:")) {
      const comma = src.indexOf(",");
      const mime = src.slice(5, src.indexOf(";"));
      out.push({ key: `a${++seq}`, wire: { kind: "image", data: src.slice(comma + 1), mime, name: p.name }, preview: { ...p, src } });
    } else if (p.path) {
      out.push({ key: `a${++seq}`, wire: { kind: "file", path: p.path }, preview: p });
    }
  }
  return out;
}
