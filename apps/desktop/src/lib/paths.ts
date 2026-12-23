import type { FileHit } from "./types";

/** File types the app can show inline as a picture (the formats the webview and the agents both accept) */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

export const isImagePath = (path: string) => IMAGE_EXT.test(path);

/** The last segment of a `/`-separated path, ignoring trailing slashes ("a/b/" gives "b"). For paths that may use
 * Windows separators, use fileNameOf in ./urls */
export const baseName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/** Search hits that are files inside the folder searched (path completion may also offer folders and paths outside it) */
export const filesInside = (hits: FileHit[]) =>
  hits.filter((h) => !h.directory && !h.path.startsWith("../") && h.path !== ".." && !h.path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(h.path));
