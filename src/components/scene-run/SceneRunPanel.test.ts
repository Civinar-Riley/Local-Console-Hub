import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { SceneRun } from "../../types/scene-run";
import SceneRunPanel from "./SceneRunPanel";

type Props = Record<string, unknown> & { children?: ReactNode };
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}

const waitingRun: SceneRun = {
  groupId: "work",
  groupName: "工作组",
  action: "start",
  items: [
    { sessionId: "one", name: "应用一", status: "waiting", message: "等待 HTTP 检查成功" },
    { sessionId: "two", name: "应用二", status: "pending" },
  ],
  running: true,
  cancelRequested: false,
  waitForReady: true,
  timeoutSeconds: 30,
};

describe("scene run progress", () => {
  it("shows readiness as active progress rather than a completed command", () => {
    const tree = SceneRunPanel({ run: waitingRun, onCancel: vi.fn(), onClose: vi.fn() });
    const rendered = nodes(tree);
    const summary = rendered.find((node) => node.props.className === "scene-run__summary");
    const waitingStatus = rendered.find(
      (node) => node.props.className === "scene-run__status scene-run__status--waiting",
    );
    const hint = rendered.find((node) => node.props.className === "scene-run__hint");

    expect(Children.toArray(summary?.props.children).join("")).toContain("0/2");
    expect(waitingStatus?.props.children).toBe("等待就绪");
    expect(hint?.props.children).toContain("正在等待就绪");
    expect(rendered.some((node) => node.props["aria-label"] === "场景操作进度")).toBe(true);
  });
});
