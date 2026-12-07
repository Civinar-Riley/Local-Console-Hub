import { describe, expect, it, vi } from "vitest";
import { createConfigMaintenance } from "./useConfigMaintenance";
import type { ConfigImportPreview, ConfigMaintenanceResult } from "../types/config-maintenance";
import { createDefaultUiPreferences } from "../state/highlight-rules";

const preview: ConfigImportPreview = {
  originalConfig: "sessions: []\n",
  errors: [],
  entries: [
    {
      index: 1,
      id: "added",
      name: "New",
      kind: "add",
      messages: [],
      changedFields: [],
      requiresConfirmation: false,
    },
    {
      index: 2,
      id: "changed",
      name: "Changed",
      kind: "replace",
      messages: [],
      changedFields: ["cwd"],
      requiresConfirmation: true,
    },
    {
      index: 3,
      id: "bad",
      name: "Bad",
      kind: "invalid",
      messages: ["missing directory"],
      changedFields: [],
      requiresConfirmation: false,
    },
    {
      index: 4,
      id: "same-name",
      name: "New",
      kind: "add",
      messages: ["same name"],
      changedFields: [],
      requiresConfirmation: true,
    },
  ],
};
const result: ConfigMaintenanceResult = {
  report: { fileStatus: "loaded", sessions: [], errors: [] },
  changes: [
    { sessionId: "changed", name: "Changed", action: "deferred", message: "停止后再次重新加载" },
  ],
};
function setup() {
  const invoke = vi.fn(async (command: string): Promise<unknown> => {
    if (command === "preview_config_import") return preview;
    if (command === "read_config_import" || command === "export_config") return null;
    return result;
  });
  const applied = vi.fn();
  const importPreferences = vi.fn((apply: () => Promise<ConfigMaintenanceResult>) => apply());
  return {
    controller: createConfigMaintenance({ invoke, applied, importPreferences }),
    invoke,
    applied,
    importPreferences,
  };
}

describe("configuration maintenance", () => {
  it("exports without environment values unless explicitly included for either format", async () => {
    const { controller, invoke } = setup();
    await controller.export(false);
    expect(invoke).toHaveBeenLastCalledWith("export_config", {
      includeUiPreferences: false,
      includeEnvironmentValues: false,
    });
    await controller.export(true);
    expect(invoke).toHaveBeenLastCalledWith("export_config", {
      includeUiPreferences: true,
      includeEnvironmentValues: false,
    });
    await controller.export(true, true);
    expect(invoke).toHaveBeenLastCalledWith("export_config", {
      includeUiPreferences: true,
      includeEnvironmentValues: true,
    });
  });
  it("keeps a draft and makes no writes when file selection or export is cancelled", async () => {
    const { controller, invoke } = setup();
    controller.edit("draft");
    await controller.read();
    await controller.export(false);
    expect(controller.getSnapshot()).toMatchObject({
      content: "draft",
      message: null,
      busy: false,
    });
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "read_config_import",
      "export_config",
    ]);
  });

  it("requires explicit selection for replacements and same-name additions and rejects invalid entries", async () => {
    const { controller, invoke } = setup();
    controller.edit("draft");
    await controller.preview();
    expect(controller.getSnapshot().selectedIndices).toEqual([1]);
    controller.select(3, true);
    expect(controller.getSnapshot().selectedIndices).toEqual([1]);
    controller.select(2, true);
    await controller.apply();
    expect(invoke).toHaveBeenLastCalledWith("apply_config_import", {
      content: "draft",
      originalConfig: preview.originalConfig,
      selectedIndices: [1, 2],
      includeUiPreferences: false,
    });
  });

  it("invalidates the old preview after editing and refuses to apply it", async () => {
    const { controller, invoke } = setup();
    controller.edit("draft");
    await controller.preview();
    controller.edit("corrected path");
    await controller.apply();
    expect(controller.getSnapshot()).toMatchObject({
      preview: null,
      content: "corrected path",
      selectedIndices: [],
    });
    expect(invoke.mock.calls.some(([command]) => command === "apply_config_import")).toBe(false);
  });

  it("retains the preview and draft when applying fails", async () => {
    const { controller, invoke, applied } = setup();
    controller.edit("draft");
    await controller.preview();
    invoke.mockRejectedValueOnce(new Error("file changed"));
    await controller.apply();
    expect(controller.getSnapshot()).toMatchObject({
      content: "draft",
      preview,
      error: "file changed",
      busy: false,
    });
    expect(applied).not.toHaveBeenCalled();
  });

  it("adopts reload diagnostics without a list reload or lifecycle request", async () => {
    const { controller, invoke, applied } = setup();
    await controller.reload();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("reload_config");
    expect(applied).toHaveBeenCalledWith(result);
    expect(controller.getSnapshot().result?.changes[0].message).toContain("停止后");
  });

  it("permits a preference-only import and reports a partial save without dropping the source", async () => {
    const { controller, invoke, applied, importPreferences } = setup();
    controller.edit("backup package");
    invoke.mockResolvedValueOnce({ ...preview, uiPreferences: createDefaultUiPreferences() });
    await controller.preview();
    controller.select(1, false);
    controller.includePreferences(true);
    invoke.mockResolvedValueOnce({ ...result, preferencesError: "preferences read-only" });
    await controller.apply();
    expect(importPreferences).toHaveBeenCalledOnce();
    expect(applied).toHaveBeenCalledOnce();
    expect(controller.getSnapshot()).toMatchObject({
      content: "backup package",
      preview: null,
      error: "preferences read-only",
    });
  });

  it("holds the operation lock while a request is pending", async () => {
    const { controller, invoke } = setup();
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = controller.read();
    controller.edit("must not replace the selected file");
    await controller.reload();
    expect(invoke).toHaveBeenCalledOnce();
    finish({ path: "backup.yaml", content: "loaded" });
    await pending;
    expect(controller.getSnapshot()).toMatchObject({ content: "loaded", busy: false });
  });
});
