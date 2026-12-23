// How the file viewer shows a file, decided by its extension in one table. Text is the default: a file with an unknown
// extension is read as text, and the reader itself says when it turns out to be binary.
import { isImagePath } from "./paths";

export type FileKind = "image" | "svg" | "pdf" | "video" | "audio" | "table" | "markdown" | "text" | "office" | "binary";

const KIND_BY_EXT: Record<string, FileKind> = {};
const add = (kind: FileKind, exts: string) => {
  for (const ext of exts.split(" ")) KIND_BY_EXT[ext] = kind;
};
add("svg", "svg");
add("pdf", "pdf");
add("video", "mp4 m4v mov webm ogv");
add("audio", "mp3 m4a aac wav flac oga ogg opus");
add("table", "csv tsv");
add("markdown", "md markdown");
add("office", "docx docm doc dotx xlsx xlsm xls xltx pptx pptm ppt potx odt ods odp rtf pages numbers key");
add(
  "binary",
  [
    // Archives and packages
    "zip gz tgz bz2 xz zst 7z rar tar jar war apk ipa dmg pkg msi deb rpm iso",
    // Executables and compiled code
    "exe dll so dylib a o obj lib bin class pyc pyo wasm node",
    // Fonts
    "ttf otf woff woff2 eot",
    // Images the viewer does not show
    "bmp ico icns tif tiff heic heif psd ai sketch fig xcf raw cr2 nef",
    // Other media and data
    "avi mkv wmv flv mid midi sqlite sqlite3 db mdb parquet npy npz pkl h5 onnx pt safetensors",
  ].join(" "),
);

/** The extension of a path's file name, lowercased ("" when it has none) */
export function extOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** How the viewer shows the file at `path` */
export function fileKindOf(path: string): FileKind {
  if (isImagePath(path)) return "image";
  return KIND_BY_EXT[extOf(path)] ?? "text";
}

/** Kinds read as raw bytes (not as text) */
export const BYTE_KINDS: ReadonlySet<FileKind> = new Set(["svg", "pdf", "video", "audio"]);

/** The most bytes read for a kind; a larger file offers its own app instead */
export const BYTE_LIMIT: Partial<Record<FileKind, number>> = {
  svg: 10 * 1024 * 1024,
  pdf: 100 * 1024 * 1024,
  video: 256 * 1024 * 1024,
  audio: 100 * 1024 * 1024,
};

const MIME: Record<string, string> = {
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  flac: "audio/flac",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
};

/** The MIME type for a blob of the file's bytes */
export const mimeOf = (path: string): string => MIME[extOf(path)] ?? "application/octet-stream";

/** Kinds the find bar (⌘F) works in */
export const findableKind = (kind: FileKind) => kind === "text" || kind === "markdown";
