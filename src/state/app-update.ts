export interface UpdateRelease {
  currentVersion: string;
  version: string;
  notes: string | null;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

export interface UpdateHost {
  check(): Promise<UpdateRelease | null>;
  download(onProgress: (progress: UpdateProgress) => void): Promise<void>;
  install(): Promise<void>;
}

export interface UpdateSnapshot {
  phase:
    "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing";
  release: UpdateRelease | null;
  progress: UpdateProgress;
  error: string | null;
}

export function isUpdateRelease(value: unknown): value is UpdateRelease {
  if (value === null || typeof value !== "object") return false;
  const release = value as Record<string, unknown>;
  return (
    typeof release.currentVersion === "string" &&
    typeof release.version === "string" &&
    (release.notes === null || typeof release.notes === "string")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Owned by the application, so closing a dialog cannot lose a live download. */
export function createAppUpdater(host: UpdateHost) {
  let snapshot: UpdateSnapshot = {
    phase: "idle",
    release: null,
    progress: { downloaded: 0, total: null },
    error: null,
  };
  const listeners = new Set<() => void>();
  const publish = (change: Partial<UpdateSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  };
  const busy = () =>
    snapshot.phase === "checking" ||
    snapshot.phase === "downloading" ||
    snapshot.phase === "installing";

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async check() {
      if (busy()) return;
      publish({ phase: "checking", error: null, release: null });
      try {
        const release = await host.check();
        if (release !== null && !isUpdateRelease(release)) {
          throw new Error("更新信息无法识别，请稍后重新检查。");
        }
        publish({ phase: release === null ? "current" : "available", release });
      } catch (error) {
        publish({ phase: "idle", error: errorMessage(error) });
      }
    },
    async download() {
      if (snapshot.phase !== "available" || snapshot.release === null) return;
      publish({ phase: "downloading", error: null, progress: { downloaded: 0, total: null } });
      try {
        await host.download((progress) => {
          if (snapshot.phase === "downloading") publish({ progress });
        });
        publish({ phase: "downloaded" });
      } catch (error) {
        publish({ phase: "available", error: errorMessage(error) });
      }
    },
    async install() {
      if (snapshot.phase !== "downloaded") return;
      publish({ phase: "installing", error: null });
      try {
        await host.install();
        // Windows exits after handing over to the installer. A rejection keeps
        // the verified download available for another explicit install click.
      } catch (error) {
        publish({ phase: "downloaded", error: errorMessage(error) });
      }
    },
  };
}
