// Stands in for @tiptap/y-tiptap and @tiptap/extension-collaboration, which @tiptap/extension-drag-handle imports only
// to keep its place in a collaborative (Yjs) document. Plyfold's editor is never collaborative, so this leaves Yjs out
// of the bundle. The drag handle asks the sync plugin's state (always none here) and falls back to plain positions.
import { PluginKey } from "@tiptap/pm/state";

export const ySyncPluginKey = new PluginKey("y-sync");
export const absolutePositionToRelativePosition = () => null;
export const relativePositionToAbsolutePosition = () => null;
export const isChangeOrigin = () => false;
