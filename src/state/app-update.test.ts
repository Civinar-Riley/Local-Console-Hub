import { describe, expect, it, vi } from "vitest";
import {
  createAppUpdater,
  isUpdateRelease,
  type UpdateHost,
  type UpdateProgress,
} from "./app-update";

const release = { currentVersion: "0.3.2", version: "0.4.0", notes: "保留配置" };

function setup(overrides: Partial<UpdateHost> = {}) {
  const host = {
    check: vi.fn<UpdateHost["check"]>().mockResolvedValue(release),
    download: vi.fn<UpdateHost["download"]>().mockResolvedValue(undefined),
    install: vi.fn<UpdateHost["install"]>().mockResolvedValue(undefined),
    ...overrides,
  };
  return { host, updater: createAppUpdater(host) };
}

describe("application update flow", () => {
  it("does not install until the download succeeded and the user explicitly asks", async () => {
    const { host, updater } = setup();
    await updater.install();
    await updater.download();
    expect(host.install).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
    await updater.check();
    await updater.install();
    expect(host.install).not.toHaveBeenCalled();
    await updater.download();
    expect(updater.getSnapshot().phase).toBe("downloaded");
    expect(host.install).not.toHaveBeenCalled();
    await updater.install();
    expect(host.install).toHaveBeenCalledOnce();
  });

  it("retains progress for a reopened dialog and rejects concurrent actions", async () => {
    let finish!: () => void;
    let progress!: (value: UpdateProgress) => void;
    const download = vi.fn<UpdateHost["download"]>((onProgress) => {
      progress = onProgress;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const { updater, host } = setup({ download });
    await updater.check();
    const pending = updater.download();
    progress({ downloaded: 300, total: 1000 });
    const listener = vi.fn();
    const unsubscribe = updater.subscribe(listener);
    unsubscribe();
    await updater.check();
    await updater.download();
    await updater.install();
    expect(updater.getSnapshot().progress).toEqual({ downloaded: 300, total: 1000 });
    expect(download).toHaveBeenCalledOnce();
    expect(host.check).toHaveBeenCalledOnce();
    expect(host.install).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(updater.getSnapshot().phase).toBe("downloaded");
    expect(listener).not.toHaveBeenCalled();
  });

  it("can retry a network or signature failure without making it installable", async () => {
    const download = vi
      .fn<UpdateHost["download"]>()
      .mockRejectedValueOnce(new Error("签名验证失败"))
      .mockResolvedValueOnce(undefined);
    const { updater, host } = setup({ download });
    await updater.check();
    await updater.download();
    expect(updater.getSnapshot()).toMatchObject({ phase: "available", error: "签名验证失败" });
    await updater.install();
    expect(host.install).not.toHaveBeenCalled();
    await updater.download();
    expect(updater.getSnapshot()).toMatchObject({ phase: "downloaded", error: null });
  });

  it("retains the verified download when session cleanup or installer launch fails", async () => {
    const install = vi
      .fn<UpdateHost["install"]>()
      .mockRejectedValueOnce("服务尚未停止")
      .mockResolvedValueOnce(undefined);
    const { updater, host } = setup({ install });
    await updater.check();
    await updater.download();
    await updater.install();
    expect(updater.getSnapshot()).toMatchObject({ phase: "downloaded", error: "服务尚未停止" });
    await updater.install();
    expect(install).toHaveBeenCalledTimes(2);
    expect(host.download).toHaveBeenCalledOnce();
  });

  it.each(["failed", "downloaded"])(
    "can replace a %s download with a newly checked release",
    async (previous) => {
      const replacement = { ...release, version: "0.4.1" };
      const check = vi
        .fn<UpdateHost["check"]>()
        .mockResolvedValueOnce(release)
        .mockResolvedValueOnce(replacement);
      const download = vi.fn<UpdateHost["download"]>().mockResolvedValue(undefined);
      if (previous === "failed") download.mockRejectedValueOnce("旧附件已撤回");
      const { updater, host } = setup({ check, download });
      await updater.check();
      await updater.download();
      await updater.check();

      expect(updater.getSnapshot()).toMatchObject({
        phase: "available",
        release: replacement,
        error: null,
      });
      await updater.install();
      expect(host.install).not.toHaveBeenCalled();
      await updater.download();
      await updater.install();
      expect(download).toHaveBeenCalledTimes(2);
      expect(host.install).toHaveBeenCalledOnce();
    },
  );

  it("does not report a failed check as already up to date", async () => {
    const { updater } = setup({ check: vi.fn().mockRejectedValue("无法连接更新服务器") });
    await updater.check();
    expect(updater.getSnapshot()).toMatchObject({ phase: "idle", error: "无法连接更新服务器" });
  });

  it("clears a previously offered release when a new check fails", async () => {
    const check = vi
      .fn<UpdateHost["check"]>()
      .mockResolvedValueOnce(release)
      .mockRejectedValueOnce("离线");
    const { updater, host } = setup({ check });
    await updater.check();
    await updater.check();
    await updater.download();
    expect(updater.getSnapshot().release).toBeNull();
    expect(host.download).not.toHaveBeenCalled();
  });

  it("reports a successful empty result as current", async () => {
    const { updater } = setup({ check: vi.fn().mockResolvedValue(null) });
    await updater.check();
    expect(updater.getSnapshot()).toMatchObject({ phase: "current", release: null, error: null });
  });

  it("rejects a malformed release and never offers its download", () => {
    expect(isUpdateRelease({ version: "0.4.0", notes: null })).toBe(false);
    expect(isUpdateRelease({ ...release, notes: 42 })).toBe(false);
    expect(isUpdateRelease({ ...release, notes: null })).toBe(true);
  });
});
