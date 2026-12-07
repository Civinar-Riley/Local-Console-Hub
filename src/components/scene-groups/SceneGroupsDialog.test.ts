import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionsFromLive } from "../../state/session-view";
import SceneGroupsDialog, { type SceneGroupsDialogProps } from "./SceneGroupsDialog";

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateIndex: 0,
  refIndex: 0,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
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
}));
vi.mock("../dialog/useDialogFocus", () => ({ useDialogFocus: () => ({ current: null }) }));

type Props = Record<string, unknown> & {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: {
    target: { value?: string; checked?: boolean; valueAsNumber?: number };
    currentTarget?: { valueAsNumber: number };
  }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
};
let props: SceneGroupsDialogProps;
let tree: ReactNode;
function render() {
  hooks.stateIndex = hooks.refIndex = 0;
  tree = SceneGroupsDialog(props);
}
function nodes(node: ReactNode = tree): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function labelled(label: string) {
  const node = nodes().find((item) => item.props["aria-label"] === label);
  if (!node) throw new Error(`Missing ${label}`);
  return node;
}
function change(label: string, value: string) {
  labelled(label).props.onChange!({ target: { value } });
  render();
}
async function submit() {
  await nodes().find((node) => node.type === "form")!.props.onSubmit!({ preventDefault: vi.fn() });
  render();
}

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  props = {
    groups: [{ id: "work", name: "工作", sessionIds: ["a", "b"] }],
    readiness: { enabled: false, timeoutSeconds: 120 },
    sessions: sessionsFromLive(
      ["a", "b", "temp"].map((id) => ({
        id,
        name: id,
        sessionType: "terminal" as const,
        display: "internal" as const,
        lifecycle: "managed" as const,
        logging: { mode: "off" as const, source: "none" as const },
        ...(id === "temp" ? { temporary: true } : {}),
      })),
      [],
    ),
    saving: false,
    error: null,
    onSave: vi.fn(async () => ({ ok: true })),
    onClose: vi.fn(),
  };
  render();
});

describe("scene group editor", () => {
  it("cancels without saving or changing the original groups", () => {
    change("分组名称 1", "草稿");
    labelled("下移 a").props.onClick!();
    render();
    nodes().find((node) => node.type === "button" && node.props.children === "取消")!.props
      .onClick!();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.groups).toEqual([{ id: "work", name: "工作", sessionIds: ["a", "b"] }]);
    expect(nodes().some((node) => node.props["aria-label"] === "temp 的分组")).toBe(false);
  });

  it("retains edited name, membership and order after a refusal, then retries", async () => {
    props.onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: "无法写入" })
      .mockResolvedValueOnce({ ok: true });
    change("分组名称 1", "  开发  ");
    labelled("下移 a").props.onClick!();
    render();
    await submit();
    expect(labelled("分组名称 1").props.value).toBe("  开发  ");
    expect(
      nodes().some((node) => node.props.role === "alert" && node.props.children === "无法写入"),
    ).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onSave).toHaveBeenLastCalledWith(
      [{ id: "work", name: "开发", sessionIds: ["b", "a"] }],
      { enabled: false, timeoutSeconds: 120 },
    );
    await submit();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(vi.mocked(props.onSave).mock.calls[0]).toEqual(vi.mocked(props.onSave).mock.calls[1]);
  });

  it("removes a group only in the draft and sends explicit empty groups", async () => {
    labelled("删除分组 工作").props.onClick!();
    render();
    expect(labelled("a 的分组").props.value).toBe("");
    expect(props.groups).toHaveLength(1);
    await submit();
    expect(props.onSave).toHaveBeenCalledWith([], { enabled: false, timeoutSeconds: 120 });
  });

  it("saves readiness settings with group changes and rejects out-of-range times", async () => {
    labelled("启动后等待应用就绪").props.onChange!({ target: { value: "on", checked: true } });
    render();
    const timeout = labelled("最长等待秒数");
    timeout.props.onChange!({ target: { value: "30" }, currentTarget: { valueAsNumber: 30 } });
    render();
    await submit();
    expect(props.onSave).toHaveBeenCalledWith(
      [{ id: "work", name: "工作", sessionIds: ["a", "b"] }],
      { enabled: true, timeoutSeconds: 30 },
    );

    hooks.states = [];
    hooks.refs = [];
    props = {
      ...props,
      readiness: { enabled: false, timeoutSeconds: 120 },
      onSave: vi.fn(async () => ({ ok: true })),
    };
    render();
    labelled("最长等待秒数").props.onChange!({
      target: { value: "4" },
      currentTarget: { valueAsNumber: 4 },
    });
    render();
    await submit();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(nodes().some((node) => node.props.role === "alert")).toBe(true);
  });

  it("keeps the draft on a rejected promise and blocks repeated submits", async () => {
    let reject!: (cause: Error) => void;
    props.onSave = vi.fn(
      () =>
        new Promise<{ ok: boolean; message?: string }>((_, fail) => {
          reject = fail;
        }),
    );
    change("分组名称 1", "保留");
    const handler = nodes().find((node) => node.type === "form")!.props.onSubmit!;
    const first = handler({ preventDefault: vi.fn() });
    await handler({ preventDefault: vi.fn() });
    expect(props.onSave).toHaveBeenCalledOnce();
    reject(new Error("写入失败"));
    await first;
    render();
    expect(labelled("分组名称 1").props.value).toBe("保留");
    expect(props.onClose).not.toHaveBeenCalled();
  });
});
