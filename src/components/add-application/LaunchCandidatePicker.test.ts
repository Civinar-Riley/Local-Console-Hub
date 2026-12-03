import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { selectedProgram, type LaunchCandidate, type LaunchCategory } from "../../types/discovery";
import LaunchCandidatePicker from "./LaunchCandidatePicker";

function candidate(category: LaunchCategory, recommended = false): LaunchCandidate {
  const selected = selectedProgram(`D:/app/${category}.cmd`);
  return {
    ...selected,
    analysis: {
      ...selected.analysis,
      categories: [category],
      summary: `${category} 的内容用途说明`,
      evidence: [`${category}.cmd: 明确调用及参数`],
      conditions: [],
      limitations: [`${category} 的运行边界`],
      managedRecommended: recommended,
      managedReason: `${category} 的 Hub 目标理由`,
      windowRecommended: recommended,
      windowReason: `${category} 的原窗口目标理由`,
    },
  };
}
function render(
  candidates: LaunchCandidate[],
  selectedPath: string | null = null,
  goal: "managed" | "window" = "managed",
) {
  return renderToStaticMarkup(
    createElement(LaunchCandidatePicker, {
      scan: { name: "App", cwd: "D:/app", candidates, warnings: [], logs: [] },
      goal,
      selectedPath,
      onGoalChange: vi.fn(),
      onSelect: vi.fn(),
      onApply: vi.fn(),
    }),
  );
}

describe("launch candidate explanations", () => {
  it("shows actual summaries, behaviors, evidence, conditions, limits and goal reasons across different purposes", () => {
    const candidates = (
      [
        "foreground",
        "background",
        "window",
        "bundle",
        "network",
        "variant",
        "log_viewer",
        "maintenance",
        "unknown",
      ] as const
    ).map((category) => candidate(category));
    const markup = render(candidates);
    for (const item of candidates) {
      expect(markup).toContain(item.analysis.summary);
      expect(markup).toContain(item.analysis.evidence[0]);
      expect(markup).toContain(item.analysis.limitations[0]);
      expect(markup).toContain(item.analysis.managedReason);
    }
    expect(markup).toContain("含日志查看（查看器不代表服务）");
    expect(markup).toContain("维护操作（非日常启动）");
    expect(markup).toContain("不代表已确认适合本机");
    expect(markup).not.toContain("使用此建议</button>");
  });

  it("allows zero or multiple recommendations without selecting an entry", () => {
    expect(render([candidate("unknown")])).toContain("没有可默认推荐");
    const markup = render([candidate("foreground", true), candidate("window", true)]);
    expect(markup).toContain("有 2 个入口符合此目标");
    expect(markup).not.toMatch(/type="radio"[^>]*checked/);
    expect(markup).not.toContain("局域网或共享模式：");
    expect(markup).not.toContain("运行变体：");
  });

  it("previews a sole selected candidate with an explicit apply action and current goal reasons", () => {
    const item = candidate("background");
    const markup = render([item], item.path, "window");
    for (const text of [
      "使用此建议",
      "启动命令",
      "工作目录",
      "运行方式",
      "健康检查",
      "日志来源",
      item.analysis.windowReason,
      "当前版本不能据此接续实际服务的启停",
    ])
      expect(markup).toContain(text);
    expect(markup).toContain("条件 / 待确认");
  });

  it("shows unresolved conditions and never calls them recommended", () => {
    const item = candidate("foreground", true);
    item.analysis.conditions = ["取决于 MODE 的实际值"];
    const markup = render([item], item.path);
    expect(markup).toContain("取决于 MODE 的实际值");
    expect(markup).toContain("没有可默认推荐");
  });

  it("keeps manual input available when the scan finds no candidate", () => {
    const markup = render([]);
    expect(markup).toContain("手动填写");
    expect(markup).not.toContain("使用此建议");
  });
});
