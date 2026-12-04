import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HighlightRule } from "../../types/ui-preferences";
import type { LiveLogSource } from "../../types/log-content";
import HighlightedLogText from "./HighlightedLogText";
import LogContentViewer from "./LogContentViewer";

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateIndex: 0,
  refIndex: 0,
  scroll: vi.fn(),
  query: vi.fn(),
  reload: vi.fn(),
  source: "中文 ERROR\nnormal\nERROR failure\n",
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (index >= hooks.states.length)
      hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.states[index],
      (next: unknown) => {
        hooks.states[index] = typeof next === "function" ? next(hooks.states[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => (hooks.refs[hooks.refIndex++] ??= { current: initial }),
  useMemo: (create: () => unknown) => create(),
  useEffect: () => {},
}));
vi.mock("../../app/useLogContent", () => ({
  useLogContent: () => ({
    content: {
      text: hooks.source,
      omitted: false,
      page: { nextOffset: 100, totalBytes: 100, endOfFile: true },
    },
    busy: false,
    error: null,
    resetNotice: false,
    loadMore: vi.fn(),
    reload: vi.fn(),
  }),
}));
vi.mock("../../app/useLiveLogContent", () => ({
  useLiveLogContent: (_sessionId: string, source: LiveLogSource) => ({
    content: {
      text: hooks.source,
      omitted: false,
      page: { nextOffset: 100, totalBytes: 100, endOfFile: true },
    },
    connection:
      source === "command"
        ? { state: "exited", message: "日志命令已结束" }
        : { state: "waiting", message: "日志文件尚未出现" },
    busy: false,
    error: null,
    resetNotice: false,
    loadMore: vi.fn(),
    reload: hooks.reload,
  }),
}));
type Props = Record<string, unknown> & {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: { target: { value?: string; checked?: boolean } }) => void;
};
let tree: ReactNode;
const rules: HighlightRule[] = [
  { id: "error", text: "ERROR", enabled: true, caseSensitive: false, emphasis: "match" },
];
function render(highlightRules = rules, liveSource?: LiveLogSource) {
  hooks.stateIndex = hooks.refIndex = 0;
  tree = LogContentViewer({
    sessionId: "app",
    label: "当前日志",
    active: true,
    onClose: vi.fn(),
    highlightRules,
    liveSource,
  });
  while (isValidElement<Props>(tree) && typeof tree.type === "function") {
    tree = (tree.type as (props: Props) => ReactNode)(tree.props);
  }
  hooks.refs[0].current = {
    querySelector: hooks.query,
    scrollHeight: 1000,
    scrollTop: 0,
    clientHeight: 200,
  };
}
function nodes(value: ReactNode = tree): ReactElement<Props>[] {
  if (Array.isArray(value)) return value.flatMap((item) => nodes(item ?? null));
  if (!isValidElement<Props>(value)) return [];
  return [value, ...nodes(value.props.children ?? null)];
}
function button(label: string) {
  const node = nodes().find((item) => item.props["aria-label"] === label);
  if (!node) throw new Error(`Missing control: ${label}`);
  return node;
}
function text(value: ReactNode): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (typeof value === "string" || typeof value === "number") return String(value);
  return isValidElement<Props>(value) ? text(value.props.children) : "";
}
function renderedText() {
  const node = nodes().find((item) => item.type === HighlightedLogText);
  if (!node) throw new Error("Missing highlighted log text");
  return node.props as unknown as Parameters<typeof HighlightedLogText>[0];
}

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  hooks.query.mockReset().mockReturnValue({ scrollIntoView: hooks.scroll });
  hooks.scroll.mockReset();
  hooks.reload.mockReset();
  hooks.source = "中文 ERROR\nnormal\nERROR failure\n";
});
describe("log rule navigation", () => {
  it.each(["file", "command"] as const)(
    "reuses search and rule marks while the %s reader is disconnected",
    (source) => {
      render(rules, source);
      expect(text(tree)).toContain(
        source === "command"
          ? "日志查看器已退出 · 日志命令已结束"
          : "等待日志来源 · 日志文件尚未出现",
      );
      expect(text(tree)).toContain("关闭或重连日志不会启停服务");
      button("搜索已读取日志").props.onChange!({ target: { value: "failure" } });
      render(rules, source);
      expect(renderedText().matches).toHaveLength(1);
      expect(renderedText().ruleMatches).toHaveLength(2);
      button("下一条日志文字标记").props.onClick!();
      expect(hooks.query).toHaveBeenLastCalledWith('[data-rule-match="1"]');
      const reconnect = nodes().find(
        (node) =>
          node.type === "button" &&
          text(node).includes(source === "command" ? "重新连接日志" : "重新读取保留范围"),
      );
      reconnect!.props.onClick!();
      expect(hooks.reload).toHaveBeenCalledOnce();
      expect(renderedText().text).toBe(hooks.source);
    },
  );

  it("scrolls to rule anchors independently of temporary search", () => {
    render();
    button("搜索已读取日志").props.onChange!({ target: { value: "failure" } });
    render();
    button("下一条日志文字标记").props.onClick!();
    render();
    expect(hooks.query).toHaveBeenLastCalledWith('[data-rule-match="1"]');
    expect(hooks.scroll).toHaveBeenCalledWith({ block: "nearest" });
    expect(renderedText().matches).toHaveLength(1);
    expect(renderedText().ruleMatches).toHaveLength(2);
    expect(text(tree)).toContain("已暂停自动滚动");
    button("下一处日志匹配").props.onClick!();
    expect(hooks.query).toHaveBeenLastCalledWith('[data-match="0"]');
  });

  it("recomputes rule offsets on displayed matching lines and removes disabled rules", () => {
    render();
    button("搜索已读取日志").props.onChange!({ target: { value: "failure" } });
    render();
    const filter = nodes().find(
      (item) => item.type === "label" && text(item).includes("只看匹配行"),
    );
    const checkbox = nodes(filter).find((item) => item.type === "input");
    checkbox!.props.onChange!({ target: { checked: true } });
    render();
    expect(renderedText().text).toBe("ERROR failure");
    expect(renderedText().ruleMatches.map((match) => match.start)).toEqual([0]);
    render([]);
    expect(renderedText().ruleMatches).toHaveLength(0);
    expect(renderedText().matches).toHaveLength(1);
  });

  it("reports only an actual overflow of the rule limit", () => {
    hooks.source = "ERROR ".repeat(2000);
    render();
    expect(text(tree)).toContain("文字标记 1/2000");
    expect(text(tree)).not.toContain("仅标出前 2000 处");
    hooks.source += "ERROR";
    render();
    expect(text(tree)).toContain("文字标记 1/2000+");
    expect(text(tree)).toContain("仅提示文字命中，不代表实际故障");
  });
});
