import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectedProgram, type DirectoryScan } from "../../types/discovery";
import type { DisplayAdviceDto } from "../../types/config";
import AddApplicationDialog, { type AddApplicationDialogProps } from "./AddApplicationDialog";
import LaunchCandidatePicker from "./LaunchCandidatePicker";

// Exercise the real event handlers and effect cleanup without a browser/backend.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ deps: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  stateIndex: 0,
  refIndex: 0,
  effectIndex: 0,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (index >= hooks.states.length)
      hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.states[index],
      (value: unknown) => {
        hooks.states[index] = typeof value === "function" ? value(hooks.states[index]) : value;
      },
    ];
  },
  useRef: (initial: unknown) => (hooks.refs[hooks.refIndex++] ??= { current: initial }),
  useEffect: (create: () => void | (() => void), deps: readonly unknown[]) => {
    const index = hooks.effectIndex++;
    const previous = hooks.effects[index];
    if (
      previous &&
      deps.length === previous.deps.length &&
      deps.every((item, i) => Object.is(item, previous.deps[i]))
    )
      return;
    hooks.pending.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: create() || undefined };
    });
  },
}));
vi.mock("../dialog/useDialogFocus", () => ({ useDialogFocus: () => ({ current: null }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
function scan(directory = "D:/app"): DirectoryScan {
  return {
    name: "Application",
    cwd: directory,
    candidates: [selectedProgram(`${directory}/update.cmd`)],
    logs: [`${directory}/app.log`],
    warnings: [],
  };
}
type Props = Record<string, unknown> & {
  children?: ReactNode;
  onClick?: () => void;
  onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
};
let tree: ReactNode;
let props: AddApplicationDialogProps;
function render() {
  hooks.stateIndex = hooks.refIndex = hooks.effectIndex = 0;
  tree = AddApplicationDialog(props);
  for (const effect of hooks.pending.splice(0)) effect();
}
function nodes(node: ReactNode = tree): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function field(id: string) {
  const node = nodes().find((n) => n.props.id === id);
  if (!node) throw new Error(`Missing field ${id}`);
  return node;
}
function click(label: string) {
  const node = nodes().find((n) => n.props["aria-label"] === label);
  if (!node?.props.onClick) throw new Error(`Missing button ${label}`);
  node.props.onClick();
  render();
}
function change(id: string, value: string) {
  field(id).props.onChange!({ target: { value } });
  render();
}
function picker() {
  const node = nodes().find((n) => n.type === LaunchCandidatePicker);
  if (!node) throw new Error("Missing candidate preview");
  return node as unknown as ReactElement<Parameters<typeof LaunchCandidatePicker>[0]>;
}
async function discover() {
  click("选择应用目录");
  await flush();
  render();
}
function selectAndApply() {
  picker().props.onSelect(picker().props.scan.candidates[0].path);
  render();
  picker().props.onApply();
  render();
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  hooks.states = [];
  hooks.refs = [];
  hooks.effects = [];
  hooks.pending = [];
  props = {
    onSubmit: vi.fn(async () => ({ ok: true as const, sessionId: "app" })),
    onClose: vi.fn(),
    onPickPath: vi.fn(async () => "D:/app"),
    onScanDirectory: vi.fn(async () => scan()),
  };
  render();
});
afterEach(() => {
  for (const effect of hooks.effects) effect.cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("guided discovery ownership", () => {
  it("previews even a sole unknown/maintenance candidate without applying or starting it", async () => {
    await discover();
    expect(field("application-command").props.value).toBe("");
    picker().props.onSelect("D:/app/update.cmd");
    render();
    expect(field("application-command").props.value).toBe("");
    picker().props.onApply();
    render();
    expect(field("application-command").props.value).toBe('"D:/app/update.cmd"');
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it("shows a directly selected file as unconfirmed before applying", async () => {
    props.onPickPath = vi.fn(async () => "D:/app/start.ps1");
    render();
    click("选择启动文件");
    await flush();
    render();
    expect(picker().props.scan.candidates[0].analysis.categories).toEqual(["unknown"]);
    expect(field("application-command").props.value).toBe("");
    selectAndApply();
    expect(field("application-command").props.value).toBe(
      'pwsh -NoProfile -File "D:/app/start.ps1"',
    );
  });

  it("keeps manual command arguments and cwd when a candidate is explicitly used", async () => {
    await discover();
    change("application-command", "python local.py --private");
    change("application-cwd", "D:/manual");
    await discover();
    selectAndApply();
    expect(field("application-command").props.value).toBe("python local.py --private");
    expect(field("application-cwd").props.value).toBe("D:/manual");
  });

  it.each(["application-command", "application-cwd"])(
    "discards a scan when %s changes before the response",
    async (id) => {
      const pending = deferred<DirectoryScan>();
      props.onScanDirectory = vi.fn(() => pending.promise);
      render();
      click("选择应用目录");
      await flush();
      render();
      change(id, "manual");
      pending.resolve(scan());
      await flush();
      render();
      expect(nodes().some((n) => n.type === LaunchCandidatePicker)).toBe(false);
      expect(field(id).props.value).toBe("manual");
    },
  );

  it("does not let old display advice switch modes while candidates await confirmation", async () => {
    const pending = deferred<DisplayAdviceDto | null>();
    props.onRecommendDisplay = vi.fn(() => pending.promise);
    render();
    change("application-command", "python app.py");
    await vi.advanceTimersByTimeAsync(250);
    await discover();
    pending.resolve({ recommended: "window", reason: "OLD" });
    await flush();
    render();
    expect(
      nodes().find((n) => n.props.role === "radio" && n.props.children === "Hub 内显示")?.props[
        "aria-checked"
      ],
    ).toBe(true);
  });

  it("binds display advice to both command and cwd and handles rejected advice", async () => {
    const previous = deferred<DisplayAdviceDto | null>();
    props.onRecommendDisplay = vi
      .fn()
      .mockReturnValueOnce(previous.promise)
      .mockRejectedValueOnce(new Error("unavailable"));
    render();
    change("application-command", "app.exe");
    await vi.advanceTimersByTimeAsync(250);
    change("application-cwd", "D:/other");
    previous.resolve({ recommended: "window", reason: "OLD DIRECTORY" });
    await flush();
    render();
    expect(nodes().some((n) => n.props.children === "OLD DIRECTORY")).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    render();
    expect(
      nodes().find((n) => n.props.role === "radio" && n.props.children === "Hub 内显示")?.props[
        "aria-checked"
      ],
    ).toBe(true);
  });

  it("keeps the form open on save refusal and never starts an application", async () => {
    props.onSubmit = vi.fn(async () => ({ ok: false as const, message: "保存失败" }));
    render();
    const form = nodes().find((n) => n.type === "form")!;
    await form.props.onSubmit!({ preventDefault: vi.fn() });
    render();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(nodes().some((n) => n.props.role === "alert" && n.props.children === "保存失败")).toBe(
      true,
    );
  });
});
