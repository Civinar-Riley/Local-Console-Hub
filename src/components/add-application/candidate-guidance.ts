import type { DisplayModeValue } from "../../types/config";
import type { LaunchCandidate, LaunchCategory } from "../../types/discovery";

export type CandidateGoal = "managed" | "window";

export const CANDIDATE_BEHAVIORS: Record<LaunchCategory, string> = {
  foreground: "当前终端直接运行：可捕获的输出能在 Hub 查看；是否持续运行需启动确认。",
  background: "后台启动：入口可能先退出，不能据此确认实际服务已结束。",
  window: "自带独立窗口：输出可能留在应用自己的窗口中。",
  bundle: "多个运行命令：具体组件和调用顺序见依据，未确认会同时运行。",
  network: "局域网或共享模式：监听范围与仅本机不同，须自行确认需要。",
  variant: "运行变体：依赖和适用条件见依据，不代表已确认适合本机。",
  log_viewer: "日志查看：查看已有服务的日志，不等于启动服务。",
  maintenance: "维护操作：可能安装、更新、重启或修改环境，不是日常启动。",
  unknown: "用途未确认：缺少足够依据，不能认定是日常启动入口。",
};

const NOT_DEFAULT: ReadonlySet<LaunchCategory> = new Set([
  "background",
  "network",
  "maintenance",
  "log_viewer",
  "unknown",
]);

export function candidateRecommended(candidate: LaunchCandidate, goal: CandidateGoal): boolean {
  const analysis = candidate.analysis;
  return (
    analysis.conditions.length === 0 &&
    !analysis.categories.some((category) => NOT_DEFAULT.has(category)) &&
    (goal === "managed" ? analysis.managedRecommended : analysis.windowRecommended)
  );
}

export function candidateReason(candidate: LaunchCandidate, goal: CandidateGoal): string {
  return goal === "managed" ? candidate.analysis.managedReason : candidate.analysis.windowReason;
}

export interface CandidateFormValues {
  command: string;
  cwd: string;
  port: string;
  display: DisplayModeValue;
  policy: string;
  manageLifecycle: boolean;
}

/** Only untouched fields can receive a suggestion; saved fields are all manual. */
export function candidatePatch(
  candidate: LaunchCandidate,
  goal: CandidateGoal,
  current: CandidateFormValues,
  dirty: ReadonlySet<string>,
): Partial<CandidateFormValues> {
  const patch: Partial<CandidateFormValues> = {};
  if (!dirty.has("command")) patch.command = candidate.command;
  if (!dirty.has("cwd")) patch.cwd = candidate.cwd;
  const command = patch.command ?? current.command;
  const cwd = patch.cwd ?? current.cwd;
  // Port/display/logging suggestions belong to this launch method, not to a
  // different manually entered command or working directory.
  if (command.trim() !== candidate.command.trim() || cwd.trim() !== candidate.cwd.trim())
    return patch;
  if (!dirty.has("port")) patch.port = candidate.port === null ? "" : String(candidate.port);
  const display = goal === "managed" ? "internal" : "window";
  const capturing = ["on_error", "always", "manual"].includes(current.policy);
  if (
    !dirty.has("display") &&
    !dirty.has("lifecycle") &&
    !(display === "window" && dirty.has("policy") && capturing)
  ) {
    patch.display = display;
    if (display === "window" && capturing && !dirty.has("policy")) patch.policy = "";
    if (!dirty.has("lifecycle")) patch.manageLifecycle = false;
  }
  return patch;
}
