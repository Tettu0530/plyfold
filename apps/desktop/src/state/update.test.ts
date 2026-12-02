import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DownloadEvent } from "@tauri-apps/plugin-updater";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  relaunch: vi.fn(),
  isWindows: false,
}));

vi.mock("@/lib/api", () => ({ inTauri: true }));
vi.mock("@/lib/platform", () => ({
  get isWindows() {
    return mocks.isWindows;
  },
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));

const fakeUpdate = () => ({
  version: "0.12.0",
  download: vi.fn<(onEvent: (event: DownloadEvent) => void) => Promise<void>>().mockResolvedValue(undefined),
  install: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
});

beforeEach(() => {
  vi.resetModules();
  mocks.check.mockReset();
  mocks.relaunch.mockReset().mockResolvedValue(undefined);
  mocks.isWindows = false;
});

describe("in-app updates", () => {
  it("asks once the download is verified and keeps it after Later", async () => {
    const update = fakeUpdate();
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    update.download.mockImplementation((event) => {
      event({ event: "Finished" });
      return promise;
    });
    mocks.check.mockResolvedValue(update);
    const app = await import("./update");
    await app.checkForUpdate();
    const downloading = app.downloadUpdate();
    expect(app.useUpdate.getState().state.kind).toBe("downloading");
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(false);
    finish();
    await downloading;
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(true);
    expect(update.install).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();

    app.showUpdatePrompt(false);
    await app.checkForUpdate(true);
    expect(mocks.check).toHaveBeenCalledTimes(1);
    await app.restartForUpdate();
    expect(update.install).not.toHaveBeenCalled();

    app.showUpdatePrompt(true);
    await app.restartForUpdate();
    expect(update.download).toHaveBeenCalledTimes(1);
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
  });

  it("keeps an unsuccessful download available to retry without showing the restart prompt", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    update.download.mockRejectedValueOnce(new Error("Verification failed"));
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();
    expect(app.useUpdate.getState().state).toMatchObject({ kind: "available", error: "Error: Verification failed" });
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(false);
    await app.downloadUpdate();
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(true);
    expect(update.install).not.toHaveBeenCalled();
  });

  it("offers another restart if relaunch fails after the update was installed", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    mocks.relaunch.mockRejectedValueOnce(new Error("Restart failed"));
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();
    await app.restartForUpdate();
    expect(app.useUpdate.getState().state).toMatchObject({ kind: "downloaded", prompt: true, error: "Error: Restart failed" });
    await app.restartForUpdate();
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.relaunch).toHaveBeenCalledTimes(2);
  });

  it("lets the Windows installer restart Plyfold", async () => {
    mocks.isWindows = true;
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();
    await app.restartForUpdate();
    expect(update.install).toHaveBeenCalledWith({ restartAfterInstall: true });
    expect(mocks.relaunch).not.toHaveBeenCalled();
  });
});
