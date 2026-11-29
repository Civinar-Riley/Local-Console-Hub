import { useState, useSyncExternalStore } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  createAppUpdater,
  isUpdateRelease,
  type UpdateHost,
  type UpdateProgress,
} from "../state/app-update";

const updateHost: UpdateHost = {
  async check() {
    const result = await invoke<unknown>("check_for_update");
    if (result !== null && !isUpdateRelease(result)) {
      throw new Error("更新信息无法识别，请稍后重新检查。");
    }
    return result;
  },
  async download(onProgress) {
    const channel = new Channel<UpdateProgress>();
    channel.onmessage = onProgress;
    await invoke("download_update", { onProgress: channel });
  },
  async install() {
    await invoke("install_update");
  },
};

export function useAppUpdate() {
  const [updater] = useState(() => createAppUpdater(updateHost));
  const snapshot = useSyncExternalStore(
    updater.subscribe,
    updater.getSnapshot,
    updater.getSnapshot,
  );
  return {
    ...snapshot,
    check: updater.check,
    download: updater.download,
    install: updater.install,
  };
}

export type AppUpdate = ReturnType<typeof useAppUpdate>;
