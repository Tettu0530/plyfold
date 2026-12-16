// Installing a `.plyfold-plugin`: the file is unpacked and checked in Rust, shown in a dialog, and installed only when
// the person confirms. Packages arrive from Settings, from a drop on the window or from the OS (a double-click)
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";

import { api, inTauri } from "@/lib/api";
import { setPackageDrop } from "@/lib/drop";
import type { PackagePreview } from "@/lib/types";
import { usePluginsVersion } from "./plugins";

export const PACKAGE_EXT = ".plyfold-plugin";

interface PackageState {
  /** Packages waiting their turn, oldest first */
  queue: string[];
  /** The package being shown */
  preview: PackagePreview | null;
  /** The file that could not be opened, with why */
  failed: { path: string; error: string } | null;
  busy: boolean;
}

export const usePluginPackage = create<PackageState>(() => ({ queue: [], preview: null, failed: null, busy: false }));

export function isPackage(path: string): boolean {
  return path.toLowerCase().endsWith(PACKAGE_EXT);
}

/** Show these packages, one after another */
export function openPackages(paths: string[]) {
  const found = paths.filter(isPackage);
  if (!found.length) return;
  usePluginPackage.setState((s) => ({ queue: [...s.queue, ...found] }));
  void next();
}

async function next() {
  const s = usePluginPackage.getState();
  if (s.preview || s.failed || s.busy || !s.queue.length) return;
  const [path, ...rest] = s.queue;
  usePluginPackage.setState({ queue: rest, busy: true });
  try {
    const preview = await api.previewPluginPackage(path);
    usePluginPackage.setState({ preview, busy: false });
  } catch (e) {
    usePluginPackage.setState({ failed: { path, error: String(e) }, busy: false });
  }
}

/** Install the package shown */
export async function installPackage() {
  const { preview } = usePluginPackage.getState();
  if (!preview) return;
  usePluginPackage.setState({ busy: true });
  try {
    await api.installPluginPackage(preview.token, preview.plugin.id);
    usePluginPackage.setState({ preview: null, busy: false });
    usePluginsVersion.getState().bump();
    void next();
  } catch (e) {
    usePluginPackage.setState({ preview: null, failed: { path: preview.plugin.name, error: String(e) }, busy: false });
  }
}

/** Close the dialog; a package that was not installed is removed from staging */
export function dismissPackage() {
  const { preview } = usePluginPackage.getState();
  if (preview) void api.discardPluginPackage(preview.token).catch(() => {});
  usePluginPackage.setState({ preview: null, failed: null, busy: false });
  void next();
}

let watching = false;

/** Take packages the OS opened the app with, now and later, and packages dropped on the window */
export function watchPackages() {
  if (watching || !inTauri) return;
  watching = true;
  setPackageDrop(openPackages);
  const take = () =>
    void api
      .takeOpenedPackages()
      .then(openPackages)
      .catch(() => {});
  void listen("plugin-package-opened", take);
  take();
}
