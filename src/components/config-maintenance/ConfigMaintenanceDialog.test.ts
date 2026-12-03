import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import ConfigMaintenanceDialog from "./ConfigMaintenanceDialog";
import { createConfigMaintenance } from "../../app/useConfigMaintenance";
import { FIXTURE_SESSIONS } from "../../state/fixtures";
import type { ConfigImportPreview } from "../../types/config-maintenance";

function maintenance(preview: ConfigImportPreview) {
  const controller = createConfigMaintenance({
    invoke: vi.fn(),
    applied: vi.fn(),
    importPreferences: (apply) => apply(),
  });
  return { ...controller.getSnapshot(), controller, preview };
}

describe("configuration import preview", () => {
  it("shows the old and new values of fields beyond the launch command before overwrite", () => {
    const current = FIXTURE_SESSIONS[0].config;
    const next = {
      ...current,
      port: 9000,
      url: "http://127.0.0.1:9000",
      display: "window" as const,
    };
    const markup = renderToStaticMarkup(
      createElement(ConfigMaintenanceDialog, {
        onClose: vi.fn(),
        maintenance: maintenance({
          originalConfig: "sessions: []",
          errors: [],
          entries: [
            {
              index: 1,
              id: current.id,
              name: current.name,
              kind: "replace",
              requiresConfirmation: true,
              messages: [],
              changedFields: ["port", "url", "display"],
              current,
              incoming: next,
            },
          ],
        }),
      }),
    );
    expect(markup).toContain("确认覆盖");
    expect(markup).toContain(`${current.port} → 9000`);
    expect(markup).toContain(`${current.url} → http://127.0.0.1:9000`);
    expect(markup).toContain("internal → window");
    expect(markup).not.toContain("checked");
    expect(markup).toContain("导入所选（0）");
  });

  it("keeps invalid entries readable but unavailable for selection", () => {
    const markup = renderToStaticMarkup(
      createElement(ConfigMaintenanceDialog, {
        onClose: vi.fn(),
        maintenance: maintenance({
          originalConfig: null,
          errors: [],
          entries: [
            {
              index: 3,
              id: "missing",
              name: "待修正",
              kind: "invalid",
              requiresConfirmation: false,
              messages: ["工作目录不存在"],
              changedFields: [],
            },
          ],
        }),
      }),
    );
    expect(markup).toContain("待修正");
    expect(markup).toContain("工作目录不存在");
    expect(markup).toMatch(/type="checkbox"[^>]*disabled=""/);
  });
});
