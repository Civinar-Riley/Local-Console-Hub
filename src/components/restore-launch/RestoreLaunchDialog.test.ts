import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import RestoreLaunchDialog, {
  availableRestoreLaunchIds,
  type RestoreLaunchCandidate,
} from "./RestoreLaunchDialog";

const candidates: RestoreLaunchCandidate[] = [
  { id: "stable-service", name: "Service", available: true, running: false },
  { id: "running-app", name: "Running", available: true, running: true },
  { id: "missing-app", name: "Unavailable", available: false, running: false },
];

function render(overrides: Partial<Parameters<typeof RestoreLaunchDialog>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(RestoreLaunchDialog, {
      candidates,
      initialSelectedIds: ["stable-service"],
      onConfirm: () => {},
      onClose: () => {},
      ...overrides,
    }),
  );
}

describe("RestoreLaunchDialog", () => {
  it("passes only currently available stable IDs for confirmation", () => {
    expect(
      availableRestoreLaunchIds(candidates, ["missing-app", "running-app", "stable-service"]),
    ).toEqual(["running-app", "stable-service"]);
    expect(availableRestoreLaunchIds(candidates, ["unknown", "missing-app"])).toEqual([]);
  });

  it("offers a per-item confirmation with saved and currently running states", () => {
    const markup = render();

    expect(markup).toContain("恢复上次启动项");
    expect(markup).toContain("Service");
    expect(markup).toContain("可启动");
    expect(markup).toContain("已运行，将复用");
    const inputs = markup.match(/<input\b[^>]*>/g) ?? [];
    expect(inputs.find((input) => input.includes('value="stable-service"'))).toContain(
      'checked=""',
    );
    expect(inputs.find((input) => input.includes('value="running-app"'))).not.toContain("checked");
  });

  it("only checks available saved sessions even when history contains an unavailable ID", () => {
    const markup = render({ initialSelectedIds: candidates.map((candidate) => candidate.id) });
    const inputs = markup.match(/<input\b[^>]*>/g) ?? [];
    const selected = inputs.find((input) => input.includes('value="stable-service"'));
    const running = inputs.find((input) => input.includes('value="running-app"'));
    const unavailable = inputs.find((input) => input.includes('value="missing-app"'));

    expect(selected).toContain('checked=""');
    expect(running).toContain('checked=""');
    expect(unavailable).toContain('disabled=""');
    expect(unavailable).not.toContain('checked=""');
    expect(markup).toContain("不会重放终端输入");
  });

  it("explains missing entries without claiming they were deleted and disables them", () => {
    const markup = render();

    expect(markup).toContain("目前不可用");
    expect(markup).toContain("不能据此判断它已被删除");
    expect(
      (markup.match(/<input\b[^>]*>/g) ?? []).find((input) =>
        input.includes('value="missing-app"'),
      ),
    ).toContain('disabled=""');
  });

  it("states an empty restore history and offers no implicit start", () => {
    const markup = render({ candidates: [], initialSelectedIds: [] });

    expect(markup).toContain("还没有可恢复的已保存启动项");
    expect(markup).toMatch(/<button\b[^>]*disabled=""[^>]*>恢复选中<\/button>/);
    expect(markup).toContain("不会重放终端输入");
  });
});
