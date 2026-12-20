/** File types the app can show inline as a picture (the formats the webview and the agents both accept) */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

export const isImagePath = (path: string) => IMAGE_EXT.test(path);

/** The last segment of a `/`-separated path, ignoring trailing slashes ("a/b/" gives "b"). For paths that may use
 * Windows separators, use fileNameOf in ./urls */
export const baseName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
