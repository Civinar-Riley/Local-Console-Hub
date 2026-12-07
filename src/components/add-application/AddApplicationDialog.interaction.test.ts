import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectedProgram, type DirectoryScan } from "../../types/discovery";
import type { DisplayAdviceDto, SessionConfigDto } from "../../types/config";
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
function check(id: string, checked: boolean) {
  field(id).props.onChange!({ target: { value: "", checked } });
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
function mountInitial(initial: SessionConfigDto) {
  for (const effect of hooks.effects) effect.cleanup?.();
  hooks.states = [];
  hooks.refs = [];
  hooks.effects = [];
  hooks.pending = [];
  props.initial = initial;
  render();
}
async function submitForm() {
  await nodes().find((n) => n.type === "form")!.props.onSubmit!({ preventDefault: vi.fn() });
  render();
}
function chooseDisplay(label: "Hub 内显示" | "独立窗口") {
  nodes().find((n) => n.props.role === "radio" && n.props.children === label)!.props.onClick!();
  render();
}
function savedApplication(overrides: Partial<SessionConfigDto> = {}): SessionConfigDto {
  return {
    id: "app",
    name: "Application",
    cwd: "D:/app",
    command: "start.cmd",
    sessionType: "service",
    display: "internal",
    lifecycle: "managed",
    logging: { source: "captured", mode: "on_error" },
    ...overrides,
  };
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

describe("F11 application environment", () => {
  it("preserves literal and empty values, then removes overrides on deletion", async () => {
    mountInitial(savedApplication({ env: { MODEL_DIR: " D:/models ", EMPTY: "" } }));
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        env: { MODEL_DIR: " D:/models ", EMPTY: "" },
      }),
    );
    click("删除变量 1");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ env: { EMPTY: "" } }),
    );
    click("删除变量 1");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ env: expect.anything() }),
    );
  });

  it("adds an empty override and refuses duplicate Windows names before saving", async () => {
    click("添加环境变量");
    change("application-env-name-0", "HTTP_PROXY");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ env: { HTTP_PROXY: "" } }),
    );
    vi.mocked(props.onSubmit).mockClear();
    click("添加环境变量");
    change("application-env-name-1", "http_proxy");
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(nodes().some((n) => String(n.props.children).includes("变量名不能重复"))).toBe(true);
  });

  it("rejects invalid names and shows backend environment refusals beside the list", async () => {
    click("添加环境变量");
    change("application-env-name-0", "1INVALID");
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenCalled();
    change("application-env-name-0", "VALID");
    vi.mocked(props.onSubmit).mockResolvedValueOnce({
      ok: false,
      field: "env.VALID",
      message: "变量未保存",
    });
    await submitForm();
    expect(
      nodes().some(
        (n) => n.props.className === "dialog__field-error" && n.props.children === "变量未保存",
      ),
    ).toBe(true);
  });
});

describe("F08 launch and log source form", () => {
  it("leaves retry disabled by default and submits enabled limits for managed services", async () => {
    expect(nodes().some((node) => node.props.id === "application-retry-enabled")).toBe(true);
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith({ name: "", cwd: "", command: "" });

    check("application-retry-enabled", true);
    expect(field("application-retry-max-attempts").props.value).toBe("3");
    expect(field("application-retry-interval").props.value).toBe("10");
    change("application-retry-max-attempts", "10");
    change("application-retry-interval", "3600");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ retry: { maxAttempts: 10, intervalSeconds: 3600 } }),
    );
    expect(
      nodes().some(
        (node) =>
          node.props.children ===
          "达到次数后停止；仅异常退出会重试；启动成功不会立即重置重试预算。",
      ),
    ).toBe(true);
  });

  it.each([
    ["application-retry-max-attempts", "0"],
    ["application-retry-max-attempts", "11"],
    ["application-retry-interval", "0"],
    ["application-retry-interval", "3601"],
  ])("refuses retry value %s=%s before IPC", async (id, value) => {
    check("application-retry-enabled", true);
    change(id, value);
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(field(id).props["aria-invalid"]).toBe(true);
  });

  it("prefills and clears a saved retry policy in edit mode", async () => {
    const initial = savedApplication({
      display: "window",
      lifecycle: "managed",
      retry: { maxAttempts: 4, intervalSeconds: 45 },
    });
    mountInitial(initial);
    expect(field("application-retry-enabled").props.checked).toBe(true);
    expect(field("application-retry-max-attempts").props.value).toBe("4");
    expect(field("application-retry-interval").props.value).toBe("45");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ retry: { maxAttempts: 4, intervalSeconds: 45 } }),
    );
    check("application-retry-enabled", false);
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ retry: expect.anything() }),
    );
  });

  it("does not offer retry for a Hub-independent application", async () => {
    mountInitial(savedApplication({ display: "window", lifecycle: "independent" }));
    expect(nodes().some((node) => node.props.id === "application-retry-enabled")).toBe(false);
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenLastCalledWith(
      expect.objectContaining({ retry: expect.anything() }),
    );
  });

  it("leaves the default persistent block absent and keeps explicit saved persistent behavior", async () => {
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith({ name: "", cwd: "", command: "" });
    mountInitial(savedApplication({ launch: { behavior: "persistent", waitSeconds: 30 } }));
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        launch: { behavior: "persistent", waitSeconds: 30 },
      }),
    );
  });

  it("requires an actual service program before saving a launcher", async () => {
    change("application-launch-behavior", "launcher");
    expect(field("application-launch-wait").props.value).toBe("30");
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(field("application-target-program").props["aria-invalid"]).toBe(true);
    expect(nodes().some((n) => n.props.children === "请填写要跟踪的实际服务程序。")).toBe(true);
  });

  it("submits one literal argument per line and allows a PID file that will appear later", async () => {
    change("application-launch-behavior", "launcher");
    change("application-target-program", "D:/app/pythonw.exe");
    change(
      "application-target-args",
      'server.py\n\n--name\ntwo words\n"quoted value"\n leading and trailing \n',
    );
    change("application-target-pid-file", "run/future service.pid");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        launch: {
          behavior: "launcher",
          target: {
            program: "D:/app/pythonw.exe",
            args: ["server.py", "--name", "two words", '"quoted value"', " leading and trailing "],
            pidFile: "run/future service.pid",
          },
          waitSeconds: 30,
        },
      }),
    );
    expect(props.onPickPath).not.toHaveBeenCalled();
    expect(props.onScanDirectory).not.toHaveBeenCalled();
  });

  it.each(["", "0", "601", "1.5", "not a number"])(
    "refuses waiting time %j before IPC",
    async (value) => {
      change("application-launch-behavior", "launcher");
      change("application-target-program", "worker.exe");
      change("application-launch-wait", value);
      await submitForm();
      expect(props.onSubmit).not.toHaveBeenCalled();
      expect(field("application-launch-wait").props["aria-invalid"]).toBe(true);
    },
  );

  it.each(["1", "600"])(
    "accepts waiting time boundary %s and omits blank PID files",
    async (value) => {
      change("application-launch-behavior", "launcher");
      change("application-target-program", "worker.exe");
      change("application-launch-wait", value);
      change("application-target-pid-file", "  ");
      await submitForm();
      expect(props.onSubmit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          launch: {
            behavior: "launcher",
            target: { program: "worker.exe", args: [] },
            waitSeconds: Number(value),
          },
        }),
      );
    },
  );

  it("roundtrips all saved launcher and log fields, including existing empty arguments", async () => {
    const initial = savedApplication({
      display: "window",
      lifecycle: "managed",
      launch: {
        behavior: "launcher",
        target: {
          program: "pythonw.exe",
          args: ["server.py", "", "two words"],
          pidFile: "run/service.pid",
        },
        waitSeconds: 75,
      },
      logging: {
        source: "command",
        mode: "off",
        command: "  python tail.py --follow  ",
        cwd: "D:/app/viewer",
      },
    });
    mountInitial(initial);
    expect(field("application-launch-behavior").props.value).toBe("launcher");
    expect(field("application-target-program").props.value).toBe("pythonw.exe");
    expect(field("application-target-args").props.value).toBe("server.py\n\ntwo words");
    expect(field("application-target-pid-file").props.value).toBe("run/service.pid");
    expect(field("application-launch-wait").props.value).toBe("75");
    expect(field("application-log-policy").props.value).toBe("cmd");
    expect(field("application-log-command").props.value).toBe(initial.logging.command);
    expect(field("application-log-cwd").props.value).toBe(initial.logging.cwd);
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith({
      name: initial.name,
      cwd: initial.cwd,
      command: initial.command,
      display: "window",
      lifecycle: "managed",
      launch: initial.launch,
      logging: initial.logging,
    });
  });

  it("retains hidden launcher values while the user compares entry behavior", async () => {
    change("application-launch-behavior", "launcher");
    change("application-target-program", "worker.exe");
    change("application-target-args", "--service\nworker.py");
    change("application-target-pid-file", "worker.pid");
    change("application-launch-wait", "90");
    change("application-launch-behavior", "persistent");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith({ name: "", cwd: "", command: "" });
    change("application-launch-behavior", "launcher");
    expect(field("application-target-program").props.value).toBe("worker.exe");
    expect(field("application-target-args").props.value).toBe("--service\nworker.py");
    expect(field("application-target-pid-file").props.value).toBe("worker.pid");
    expect(field("application-launch-wait").props.value).toBe("90");
  });

  it("requires a viewer command and inherits the app directory when its cwd is blank", async () => {
    change("application-log-policy", "cmd");
    await submitForm();
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(field("application-log-command").props["aria-invalid"]).toBe(true);
    change("application-log-command", '  python "tail script.py" --token=$TOKEN  ');
    change("application-log-cwd", "  ");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        logging: {
          mode: "off",
          source: "command",
          command: '  python "tail script.py" --token=$TOKEN  ',
        },
      }),
    );
  });

  it("keeps a command log source and its raw fields across both display modes", async () => {
    change("application-log-policy", "cmd");
    change("application-log-command", "  tail.exe --follow  ");
    change("application-log-cwd", " D:/viewer ");
    for (const label of ["独立窗口", "Hub 内显示", "独立窗口"] as const) {
      chooseDisplay(label);
      expect(field("application-log-policy").props.value).toBe("cmd");
      expect(field("application-log-command").props.value).toBe("  tail.exe --follow  ");
      expect(field("application-log-cwd").props.value).toBe(" D:/viewer ");
    }
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        display: "window",
        logging: {
          mode: "off",
          source: "command",
          command: "  tail.exe --follow  ",
          cwd: " D:/viewer ",
        },
      }),
    );
  });

  it("keeps each source's inputs while switching and submits only the selected source", async () => {
    change("application-log-policy", "cmd");
    change("application-log-command", "tail.exe");
    change("application-log-cwd", "D:/viewer");
    change("application-log-policy", "external");
    change("application-log", "D:/future.log");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        logging: { mode: "always", source: "external", path: "D:/future.log" },
      }),
    );
    change("application-log-policy", "cmd");
    expect(field("application-log-command").props.value).toBe("tail.exe");
    expect(field("application-log-cwd").props.value).toBe("D:/viewer");
    change("application-log-policy", "off");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        logging: { mode: "off", source: "none" },
      }),
    );
  });

  it.each([
    ["launch.behavior", "application-launch-behavior"],
    ["launch.target.program", "application-target-program"],
    ["launch.target.args", "application-target-args"],
    ["launch.target.pidFile", "application-target-pid-file"],
    ["launch.target.pid_file", "application-target-pid-file"],
    ["launch.waitSeconds", "application-launch-wait"],
    ["launch.wait_seconds", "application-launch-wait"],
    ["logging.command", "application-log-command"],
    ["logging.cwd", "application-log-cwd"],
  ])("places backend refusal %s beside its input", async (errorField, input) => {
    props.onSubmit = vi.fn(async () => ({
      ok: false as const,
      field: errorField,
      message: "字段不被接受",
    }));
    render();
    change("application-launch-behavior", "launcher");
    change("application-target-program", "worker.exe");
    change("application-log-policy", "cmd");
    change("application-log-command", "tail.exe");
    await submitForm();
    expect(field(input).props["aria-invalid"]).toBe(true);
    expect(
      nodes().some(
        (n) => n.props.className === "dialog__field-error" && n.props.children === "字段不被接受",
      ),
    ).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each(["launch.futureField", "logging.futureField"])(
    "shows unknown %s errors in the banner",
    async (errorField) => {
      props.onSubmit = vi.fn(async () => ({
        ok: false as const,
        field: errorField,
        message: "新字段错误",
      }));
      render();
      await submitForm();
      expect(
        nodes().some((n) => n.props.role === "alert" && n.props.children === "新字段错误"),
      ).toBe(true);
      expect(props.onClose).not.toHaveBeenCalled();
    },
  );

  it("keeps a field refusal in the banner when the user hides that field", async () => {
    props.onSubmit = vi.fn(async () => ({
      ok: false as const,
      field: "logging.command",
      message: "日志命令错误",
    }));
    render();
    change("application-log-policy", "cmd");
    change("application-log-command", "tail.exe");
    await submitForm();
    change("application-log-policy", "off");
    expect(
      nodes().some((n) => n.props.role === "alert" && n.props.children === "日志命令错误"),
    ).toBe(true);
  });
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

  it("keeps manual service identity and log commands when a candidate is applied or rescanned", async () => {
    change("application-launch-behavior", "launcher");
    change("application-target-program", "pythonw.exe");
    change("application-target-args", "worker.py\n--service");
    change("application-target-pid-file", "run/worker.pid");
    change("application-launch-wait", "120");
    change("application-log-policy", "cmd");
    change("application-log-command", "python tail.py");
    change("application-log-cwd", "D:/viewer");
    await discover();
    picker().props.onGoalChange("window");
    render();
    selectAndApply();
    await discover();
    selectAndApply();
    expect(field("application-launch-behavior").props.value).toBe("launcher");
    expect(field("application-target-program").props.value).toBe("pythonw.exe");
    expect(field("application-target-args").props.value).toBe("worker.py\n--service");
    expect(field("application-target-pid-file").props.value).toBe("run/worker.pid");
    expect(field("application-launch-wait").props.value).toBe("120");
    expect(field("application-log-policy").props.value).toBe("cmd");
    expect(field("application-log-command").props.value).toBe("python tail.py");
    expect(field("application-log-cwd").props.value).toBe("D:/viewer");
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        display: "window",
        launch: {
          behavior: "launcher",
          target: {
            program: "pythonw.exe",
            args: ["worker.py", "--service"],
            pidFile: "run/worker.pid",
          },
          waitSeconds: 120,
        },
        logging: { mode: "off", source: "command", command: "python tail.py", cwd: "D:/viewer" },
      }),
    );
  });

  it("treats saved F08 fields as manual when a different candidate is applied", async () => {
    const initial = savedApplication({
      launch: {
        behavior: "launcher",
        target: { program: "worker.exe", args: ["--server"] },
        waitSeconds: 30,
      },
      logging: { mode: "off", source: "command", command: "tail.exe" },
    });
    mountInitial(initial);
    await discover();
    selectAndApply();
    await submitForm();
    expect(props.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        command: "start.cmd",
        launch: initial.launch,
        logging: initial.logging,
      }),
    );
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
