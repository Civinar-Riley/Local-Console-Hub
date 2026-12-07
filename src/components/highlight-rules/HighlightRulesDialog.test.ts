import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultUiPreferences } from "../../state/highlight-rules";
import HighlightRulesDialog, {
  HighlightRulesEditor,
  type HighlightRulesDialogProps,
} from "./HighlightRulesDialog";
import type { HighlightRulesSaveOutcome } from "./preferences";

const hooks = vi.hoisted(() => ({
  enabled: false,
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateIndex: 0,
  refIndex: 0,
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!hooks.enabled) return actual.useState(initial);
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
    useRef: (initial: unknown) => {
      if (!hooks.enabled) return actual.useRef(initial);
      return (hooks.refs[hooks.refIndex++] ??= { current: initial });
    },
  };
});
vi.mock("../dialog/useDialogFocus", () => ({ useDialogFocus: () => ({ current: null }) }));

type NodeProps = Record<string, unknown> & {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: { target: { value: string; checked: boolean } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
};
type EditorProps = Parameters<typeof HighlightRulesEditor>[0];
let props: EditorProps;
let tree: ReactNode;
function render() {
  hooks.enabled = true;
  hooks.stateIndex = hooks.refIndex = 0;
  tree = HighlightRulesEditor(props);
}
function nodes(node: ReactNode = tree): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<NodeProps>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function labelled(label: string) {
  const node = nodes().find((item) => item.props["aria-label"] === label);
  if (!node) throw new Error(`Missing ${label}`);
  return node;
}
function change(label: string, value: string) {
  labelled(label).props.onChange!({ target: { value, checked: false } });
  render();
}
async function submit() {
  await nodes().find((node) => node.type === "form")!.props.onSubmit!({ preventDefault: vi.fn() });
  render();
}
function hasText(text: string) {
  return nodes().some((node) => node.props.children === text);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  hooks.enabled = false;
  hooks.states = [];
  hooks.refs = [];
  props = {
    target: { scope: "session", sessionId: "a", name: "应用 A", temporary: false },
    initial: {
      disabledGlobalRuleIds: [],
      rules: [
        { id: "local", text: "ready", enabled: true, caseSensitive: false, emphasis: "match" },
      ],
    },
    globalRules: createDefaultUiPreferences().rules,
    loading: false,
    readError: null,
    onReload: vi.fn(),
    onSave: vi.fn(async () => ({ ok: true as const, persistence: "disk" as const })),
    onClose: vi.fn(),
    onSavingChange: vi.fn(),
  };
});

describe("highlight rules dialog", () => {
  it("exposes read failure and retry without rendering a default global form as saved data", () => {
    const outer: HighlightRulesDialogProps = {
      ...props,
      target: { scope: "global" },
      initial: null,
      readError: "无法读取文件",
    };
    const markup = renderToStaticMarkup(createElement(HighlightRulesDialog, outer));
    expect(markup).toContain("读取失败：无法读取文件");
    expect(markup).toContain("重试读取");
    expect(markup).not.toContain('type="submit"');
    expect(markup).toContain("不代表应用故障");
    expect(markup).toContain("不会向进程发送内容");
  });

  it("labels temporary application rules as memory only", () => {
    const markup = renderToStaticMarkup(
      createElement(HighlightRulesDialog, {
        ...props,
        target: { scope: "session", sessionId: "temp", name: "终端", temporary: true },
      }),
    );
    expect(markup).toContain("仅本次");
    expect(markup).toContain("不写入磁盘");
    expect(markup).toContain("应用到本次会话");
  });

  it("previews the draft immediately without saving, changing the source or closing", () => {
    render();
    change("关键词 1", "WAIT");
    change("试用文本", "wait ready WAIT");
    expect(
      nodes()
        .filter((node) => node.type === "mark")
        .map((node) => node.props.children),
    ).toEqual(["wait", "WAIT"]);
    expect(props.initial.rules[0].text).toBe("ready");
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    const caseOption = nodes().find(
      (node) =>
        node.type === "label" &&
        Array.isArray(node.props.children) &&
        node.props.children.includes("区分大小写"),
    )!;
    const checkbox = nodes(caseOption).find((node) => node.type === "input")!;
    checkbox.props.onChange!({ target: { checked: true, value: "" } });
    render();
    expect(
      nodes()
        .filter((node) => node.type === "mark")
        .map((node) => node.props.children),
    ).toEqual(["WAIT"]);
  });

  it("previews whole lines and keeps application-wide global exclusions in the submitted draft", async () => {
    render();
    change("关键词 1 高亮范围", "line");
    change("试用文本", "before ready after\nERROR");
    const inherited = nodes().find(
      (node) =>
        node.type === "label" &&
        nodes(node).some((child) => child.type === "span" && child.props.children === "ERROR"),
    )!;
    nodes(inherited).find((node) => node.type === "input")!.props.onChange!({
      target: { checked: false, value: "" },
    });
    render();
    expect(
      nodes()
        .filter((node) => node.type === "mark")
        .map((node) => node.props.children),
    ).toEqual(["before ready after"]);
    await submit();
    expect(props.onSave).toHaveBeenCalledWith(props.target, {
      ...props.initial,
      disabledGlobalRuleIds: ["builtin-error"],
      rules: [{ ...props.initial.rules[0], emphasis: "line" }],
    });
  });

  it("keeps edited fields and the dialog open after a save refusal, then retries the same draft", async () => {
    props.onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: "磁盘不可写" })
      .mockResolvedValueOnce({ ok: true, persistence: "disk" });
    render();
    change("关键词 1", "keep me");
    await submit();
    expect(labelled("关键词 1").props.value).toBe("keep me");
    expect(hasText("磁盘不可写")).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
    await submit();
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(vi.mocked(props.onSave).mock.calls[0][1]).toEqual(
      vi.mocked(props.onSave).mock.calls[1][1],
    );
  });

  it("pins scope and session ID even when parent selection props change", async () => {
    render();
    change("关键词 1", "belongs to A");
    props = {
      ...props,
      target: { scope: "session", sessionId: "b", name: "应用 B", temporary: true },
      initial: { rules: [], disabledGlobalRuleIds: [] },
    };
    render();
    await submit();
    expect(props.onSave).toHaveBeenCalledWith(
      { scope: "session", sessionId: "a", name: "应用 A", temporary: false },
      expect.objectContaining({ rules: [expect.objectContaining({ text: "belongs to A" })] }),
    );
  });

  it("rejects repeated submit events during a pending save", async () => {
    const reply = deferred<HighlightRulesSaveOutcome>();
    props.onSave = vi.fn(() => reply.promise);
    render();
    const handler = nodes().find((node) => node.type === "form")!.props.onSubmit!;
    const first = handler({ preventDefault: vi.fn() });
    const repeated = handler({ preventDefault: vi.fn() });
    expect(props.onSave).toHaveBeenCalledTimes(1);
    reply.resolve({ ok: false, message: "失败" });
    await first;
    await repeated;
    render();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("blocks disk saving after a read failure without discarding the draft", async () => {
    render();
    change("关键词 1", "draft survives");
    props.readError = "读取失败";
    render();
    await submit();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(labelled("关键词 1").props.value).toBe("draft survives");
    props.readError = null;
    render();
    await submit();
    expect(props.onSave).toHaveBeenCalledTimes(1);
  });

  it("validates blank and overlong Unicode keywords before any save", async () => {
    render();
    change("关键词 1", " \n ");
    await submit();
    expect(hasText("第 1 条规则的关键词不能为空白。")).toBe(true);
    change("关键词 1", "😀".repeat(257));
    await submit();
    expect(hasText("第 1 条规则的关键词最多 256 个字符。")).toBe(true);
    expect(props.onSave).not.toHaveBeenCalled();
    change("关键词 1", "😀".repeat(256));
    await submit();
    expect(props.onSave).toHaveBeenCalledTimes(1);
  });

  it("adds and deletes rules in the draft only and prevents a 65th rule", () => {
    props.initial = {
      disabledGlobalRuleIds: [],
      rules: Array.from({ length: 64 }, (_, i) => ({ ...props.initial.rules[0], id: String(i) })),
    };
    render();
    expect(labelled("添加关键词").props.disabled).toBe(true);
    labelled("删除关键词 1").props.onClick!();
    render();
    expect(labelled("添加关键词").props.disabled).toBe(false);
    labelled("添加关键词").props.onClick!();
    render();
    expect(labelled("添加关键词").props.disabled).toBe(true);
    expect(labelled("关键词 64").props.value).toBe("");
    expect(props.initial.rules).toHaveLength(64);
    expect(props.onSave).not.toHaveBeenCalled();
  });
});
