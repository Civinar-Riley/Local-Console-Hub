import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  isConfigImportPreview,
  isConfigMaintenanceResult,
  type ConfigImportPreview,
  type ConfigMaintenanceResult,
} from "../types/config-maintenance";
import { sessionErrorMessage } from "../types/runtime";

interface MaintenanceHost {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  importPreferences(
    apply: () => Promise<ConfigMaintenanceResult>,
  ): Promise<ConfigMaintenanceResult>;
  applied(result: ConfigMaintenanceResult): void;
}

interface MaintenanceSnapshot {
  content: string;
  path: string | null;
  preview: ConfigImportPreview | null;
  selectedIndices: number[];
  includePreferences: boolean;
  busy: boolean;
  error: string | null;
  message: string | null;
  result: ConfigMaintenanceResult | null;
}

export function createConfigMaintenance(host: MaintenanceHost) {
  let snapshot: MaintenanceSnapshot = {
    content: "",
    path: null,
    preview: null,
    selectedIndices: [],
    includePreferences: false,
    busy: false,
    error: null,
    message: null,
    result: null,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<MaintenanceSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const run = async (operation: () => Promise<void>) => {
    if (snapshot.busy) return;
    update({ busy: true, error: null, message: null });
    try {
      await operation();
    } catch (error) {
      update({ error: sessionErrorMessage(error) });
    } finally {
      update({ busy: false });
    }
  };
  const applyResult = (raw: unknown) => {
    if (!isConfigMaintenanceResult(raw))
      throw new Error("配置操作回复格式无效，请重新加载确认结果。");
    host.applied(raw);
    update({ result: raw, error: raw.preferencesError ?? null });
    return raw;
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    connect(
      applied: MaintenanceHost["applied"],
      importPreferences: MaintenanceHost["importPreferences"],
    ) {
      host.applied = applied;
      host.importPreferences = importPreferences;
    },
    edit(content: string) {
      if (snapshot.busy) return;
      update({
        content,
        preview: null,
        selectedIndices: [],
        includePreferences: false,
        result: null,
        message: null,
        error: null,
      });
    },
    select(index: number, selected: boolean) {
      const entry = snapshot.preview?.entries.find((item) => item.index === index);
      if (snapshot.busy || !entry || entry.kind === "invalid" || entry.kind === "conflict") return;
      update({
        selectedIndices: selected
          ? [...new Set([...snapshot.selectedIndices, index])]
          : snapshot.selectedIndices.filter((item) => item !== index),
      });
    },
    includePreferences(value: boolean) {
      if (!snapshot.busy)
        update({ includePreferences: value && snapshot.preview?.uiPreferences !== undefined });
    },
    read: () =>
      run(async () => {
        const raw = await host.invoke("read_config_import");
        if (raw === null) return;
        if (
          typeof raw !== "object" ||
          raw === null ||
          !("path" in raw) ||
          typeof raw.path !== "string" ||
          !("content" in raw) ||
          typeof raw.content !== "string"
        )
          throw new Error("导入文件回复格式无效。");
        update({
          content: raw.content,
          path: raw.path,
          preview: null,
          selectedIndices: [],
          includePreferences: false,
          result: null,
        });
      }),
    preview: () =>
      run(async () => {
        update({ preview: null, selectedIndices: [], result: null });
        const raw = await host.invoke("preview_config_import", { content: snapshot.content });
        if (!isConfigImportPreview(raw)) throw new Error("导入预览回复格式无效。");
        update({
          preview: raw,
          includePreferences: false,
          selectedIndices: raw.entries
            .filter((entry) => entry.kind === "add" && !entry.requiresConfirmation)
            .map((entry) => entry.index),
        });
      }),
    apply: () =>
      run(async () => {
        const { preview, content, selectedIndices, includePreferences } = snapshot;
        if (
          !preview ||
          preview.errors.length > 0 ||
          (selectedIndices.length === 0 && !includePreferences)
        ) {
          throw new Error("请先预览并选择要导入的有效条目或高亮规则。");
        }
        const apply = async () => {
          const raw = await host.invoke("apply_config_import", {
            content,
            originalConfig: preview.originalConfig,
            selectedIndices,
            includeUiPreferences: includePreferences,
          });
          if (!isConfigMaintenanceResult(raw))
            throw new Error("导入回复格式无效，请重新加载确认结果。");
          return raw;
        };
        const result = applyResult(
          await (includePreferences ? host.importPreferences(apply) : apply()),
        );
        update({
          preview: null,
          selectedIndices: [],
          includePreferences: false,
          message: result.preferencesError
            ? "启动配置已处理；高亮规则未保存。可保留内容，重新预览后重试。"
            : "导入已处理。运行中的变更请停止后再次重新加载。",
        });
      }),
    reload: () =>
      run(async () => {
        applyResult(await host.invoke("reload_config"));
        update({ preview: null, selectedIndices: [], message: "已重新读取配置；逐项结果见下方。" });
      }),
    export: (includeUiPreferences: boolean, includeEnvironmentValues = false) =>
      run(async () => {
        const raw = await host.invoke("export_config", {
          includeUiPreferences,
          includeEnvironmentValues,
        });
        if (raw === null) return;
        if (
          typeof raw !== "object" ||
          raw === null ||
          !("path" in raw) ||
          typeof raw.path !== "string"
        ) {
          throw new Error("导出回复格式无效，尚未确认文件已保存。");
        }
        update({ message: `已导出：${raw.path}` });
      }),
  };
}

export function useConfigMaintenance(
  applied: MaintenanceHost["applied"],
  importPreferences: MaintenanceHost["importPreferences"],
) {
  const [controller] = useState(() =>
    createConfigMaintenance({
      invoke: (command, args) => invoke<unknown>(command, args),
      applied,
      importPreferences,
    }),
  );
  useEffect(
    () => controller.connect(applied, importPreferences),
    [controller, applied, importPreferences],
  );
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { ...snapshot, controller };
}

export type ConfigMaintenance = ReturnType<typeof useConfigMaintenance>;
