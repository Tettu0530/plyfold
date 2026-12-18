import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DownloadEvent } from "@tauri-apps/plugin-updater";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  relaunch: vi.fn(),
  onCloseRequested: vi.fn(),
  destroy: vi.fn(),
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
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: mocks.onCloseRequested,
    destroy: mocks.destroy,
  }),
}));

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
  mocks.onCloseRequested.mockReset().mockResolvedValue(() => {});
  mocks.destroy.mockReset().mockResolvedValue(undefined);
  mocks.isWindows = false;
});

describe("in-app updates", () => {
  it("computes download percent cleanly and clamps to 100", async () => {
    const app = await import("./update");
    expect(app.downloadPercent(0, null)).toBeNull();
    expect(app.downloadPercent(50, 0)).toBeNull();
    expect(app.downloadPercent(25, 100)).toBe(25);
    expect(app.downloadPercent(150, 100)).toBe(100);
  });

  it("asks once the download is verified and keeps it after Later", async () => {
    const update = fakeUpdate();
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    update.download.mockImplementation((event) => {
      event({ event: "Started", data: { contentLength: 200 } });
      event({ event: "Progress", data: { chunkLength: 100 } });
      event({ event: "Finished" });
      return promise;
    });
    mocks.check.mockResolvedValue(update);
    const app = await import("./update");
    await app.checkForUpdate();
    const downloading = app.downloadUpdate();
    await vi.waitFor(() => expect(app.useUpdate.getState().state).toEqual({ kind: "downloading", version: "0.12.0", done: 100, total: 200 }));
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(false);
    finish();
    await downloading;
    expect(app.updatePromptIsOpen(app.useUpdate.getState().state)).toBe(true);
    expect(update.install).not.toHaveBeenCalled();
    expect(mocks.relaunch).not.toHaveBeenCalled();

    app.showUpdatePrompt(false);
    await app.checkForUpdate(true);
    // Once at the check, once more before the download; nothing while the download waits for a restart
    expect(mocks.check).toHaveBeenCalledTimes(2);
    await app.restartForUpdate();
    expect(update.install).not.toHaveBeenCalled();

    app.showUpdatePrompt(true);
    await app.restartForUpdate();
    expect(update.download).toHaveBeenCalledTimes(1);
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
  });

  it("installs without relaunching on macOS/Linux when Update on next launch is chosen", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();

    await app.installOnNextLaunch();
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(app.useUpdate.getState().state).toEqual({
      kind: "downloaded",
      version: "0.12.0",
      prompt: false,
      installed: true,
      nextLaunch: true,
    });

    // If the user later decides to restart now, relaunch without reinstalling
    app.showUpdatePrompt(true);
    await app.restartForUpdate();
    expect(update.install).toHaveBeenCalledTimes(1);
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
  });

  it("keeps the dialog open with an error if installing for next launch fails", async () => {
    const update = fakeUpdate();
    update.install.mockRejectedValueOnce(new Error("Permission denied"));
    mocks.check.mockResolvedValue(update);
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();

    await app.installOnNextLaunch();
    expect(app.useUpdate.getState().state).toMatchObject({
      kind: "downloaded",
      prompt: true,
      installed: false,
      error: "Error: Permission denied",
    });
  });

  it("defers Windows installation until the window closes when Update on next launch is chosen", async () => {
    mocks.isWindows = true;
    const update = fakeUpdate();
    mocks.check.mockResolvedValue(update);
    let closeHandler: ((event: { preventDefault: () => void }) => void) | null = null;
    mocks.onCloseRequested.mockImplementation(async (cb: (event: { preventDefault: () => void }) => void) => {
      closeHandler = cb;
      return () => {};
    });

    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();

    await app.installOnNextLaunch();
    expect(update.install).not.toHaveBeenCalled();
    expect(app.useUpdate.getState().state).toEqual({
      kind: "downloaded",
      version: "0.12.0",
      prompt: false,
      installed: false,
      nextLaunch: true,
    });

    await vi.waitFor(() => expect(closeHandler).not.toBeNull());
    const preventDefault = vi.fn();
    closeHandler!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(update.install).toHaveBeenCalledWith({ restartAfterInstall: false });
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

  it("downloads the newest version when a newer one appeared after the check", async () => {
    const old = fakeUpdate();
    const newer = { ...fakeUpdate(), version: "0.13.0" };
    mocks.check.mockResolvedValueOnce(old).mockResolvedValueOnce(newer);
    const app = await import("./update");
    await app.checkForUpdate();
    expect(app.useUpdate.getState().state).toEqual({ kind: "available", version: "0.12.0" });
    await app.downloadUpdate();
    expect(old.download).not.toHaveBeenCalled();
    expect(old.close).toHaveBeenCalled();
    expect(newer.download).toHaveBeenCalledTimes(1);
    expect(app.useUpdate.getState().state).toMatchObject({ kind: "downloaded", version: "0.13.0" });
  });

  it("drops the offer when the feed no longer has anything newer", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValueOnce(update).mockResolvedValueOnce(null);
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();
    expect(update.download).not.toHaveBeenCalled();
    expect(app.useUpdate.getState().state).toEqual({ kind: "current" });
  });

  it("downloads what was found when the feed cannot be reached again", async () => {
    const update = fakeUpdate();
    mocks.check.mockResolvedValueOnce(update).mockRejectedValueOnce(new Error("offline"));
    const app = await import("./update");
    await app.checkForUpdate();
    await app.downloadUpdate();
    expect(update.download).toHaveBeenCalledTimes(1);
    expect(app.useUpdate.getState().state).toMatchObject({ kind: "downloaded", version: "0.12.0" });
  });

  it("checks again while an update is offered", async () => {
    const old = fakeUpdate();
    const newer = { ...fakeUpdate(), version: "0.13.0" };
    mocks.check.mockResolvedValueOnce(old).mockResolvedValueOnce(newer);
    const app = await import("./update");
    await app.checkForUpdate();
    await app.checkForUpdate();
    expect(old.close).toHaveBeenCalled();
    expect(app.useUpdate.getState().state).toEqual({ kind: "available", version: "0.13.0" });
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
