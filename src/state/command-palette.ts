import { availableActions } from "./derivations";
import type { SessionView } from "./session-view";

export type PaletteCommandAction =
  "switch" | "start" | "stop" | "restart" | "open-url" | "open-directory";

export interface PaletteCommand {
  id: string;
  sessionId: string;
  sessionName: string;
  action: PaletteCommandAction;
  label: string;
  description: string;
  disabledReason: string | null;
  selected: boolean;
}

export interface PaletteCommandOptions {
  query?: string;
  selectedSessionId: string;
  live: boolean;
  pendingSessionIds?: ReadonlySet<string>;
  closingSessionIds?: ReadonlySet<string>;
}

const COMMANDS: ReadonlyArray<{
  action: Exclude<PaletteCommandAction, "switch">;
  label: string;
}> = [
  { action: "start", label: "启动 / 打开" },
  { action: "stop", label: "停止" },
  { action: "restart", label: "重启" },
  { action: "open-url", label: "打开网页" },
  { action: "open-directory", label: "打开目录" },
];

/** Build searchable commands without starting work or guessing missing data. */
export function paletteCommands(
  sessions: readonly SessionView[],
  options: PaletteCommandOptions,
): PaletteCommand[] {
  const query = options.query?.trim().toLocaleLowerCase() ?? "";
  return sessions.flatMap((session) => {
    const { config, runtime } = session;
    const searchable = [config.name, config.id, config.purpose ?? "", config.sessionType]
      .join(" ")
      .toLocaleLowerCase();
    const actions = availableActions(config, runtime);
    const selected = config.id === options.selectedSessionId;
    const pending = options.pendingSessionIds?.has(config.id) ?? false;
    const closing = options.closingSessionIds?.has(config.id) ?? false;
    const lifecycleBusy = session.busy === true || pending || closing;
    const busyReason = closing
      ? "正在关闭会话"
      : pending
        ? "已有会话操作正在进行"
        : session.busy === true
          ? "会话当前忙碌"
          : "";

    const switchCommand: PaletteCommand = {
      id: `${config.id}:switch`,
      sessionId: config.id,
      sessionName: config.name,
      action: "switch",
      label: "切换到应用",
      description: selected ? "当前已选中" : (config.purpose ?? config.id),
      disabledReason: selected ? "当前已选中" : null,
      selected,
    };

    const commands = COMMANDS.map(({ action, label }): PaletteCommand => {
      let disabledReason: string | null = null;
      switch (action) {
        case "start":
          if (!options.live) disabledReason = "尚未连接到后端";
          else if (!actions.start) {
            disabledReason =
              runtime.status === "starting" || runtime.status === "stopping"
                ? "会话正在启停"
                : "当前状态不能启动；请先结束旧运行或确认服务归属";
          }
          break;
        case "stop":
          if (!options.live) disabledReason = "尚未连接到后端";
          else if (!actions.stop) {
            disabledReason = !actions.managed
              ? "此应用由自己管理生命周期"
              : actions.associated
                ? "这是 Hub 外部的实例，Hub 不会结束它"
                : "当前没有可由 Hub 停止的运行";
          } else if (actions.stopDisabled) disabledReason = "会话正在启停";
          break;
        case "restart":
          if (!options.live) disabledReason = "尚未连接到后端";
          else if (!actions.restart) {
            if (
              runtime.status === "starting" ||
              runtime.status === "stopping" ||
              actions.stopDisabled
            ) {
              disabledReason = "会话正在启停";
            } else {
              disabledReason = actions.associated
                ? "这是 Hub 外部的实例，Hub 不会重启它"
                : !actions.managed
                  ? "此应用由自己管理生命周期"
                  : "需先结束旧运行或确认服务归属";
            }
          }
          break;
        case "open-url":
          if (actions.openUrl === undefined) disabledReason = "未配置网页地址";
          else if (!options.live) disabledReason = "尚未连接到后端";
          break;
        case "open-directory":
          if (!actions.directory) disabledReason = "未配置工作目录";
          else if (!options.live) disabledReason = "尚未连接到后端";
          break;
      }
      if (
        lifecycleBusy &&
        disabledReason === null &&
        action !== "open-url" &&
        action !== "open-directory"
      ) {
        disabledReason = busyReason;
      }
      const description =
        action === "open-url"
          ? (actions.openUrl ?? disabledReason ?? "")
          : action === "open-directory"
            ? (config.cwd ?? disabledReason ?? "")
            : label;
      return {
        id: `${config.id}:${action}`,
        sessionId: config.id,
        sessionName: config.name,
        action,
        label,
        description,
        disabledReason,
        selected,
      };
    });
    const entries = [switchCommand, ...commands];
    return entries.filter((command) => {
      if (!query) return true;
      return `${searchable} ${command.label} ${command.description}`
        .toLocaleLowerCase()
        .includes(query);
    });
  });
}

export function movePaletteIndex(index: number, direction: -1 | 1, count: number): number {
  if (count <= 0) return 0;
  return (index + direction + count) % count;
}

export function clampPaletteIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(index, count - 1));
}
