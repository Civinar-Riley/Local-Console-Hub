export const LAUNCH_CATEGORIES = [
  "foreground",
  "background",
  "window",
  "bundle",
  "network",
  "variant",
  "log_viewer",
  "maintenance",
  "unknown",
] as const;
export type LaunchCategory = (typeof LAUNCH_CATEGORIES)[number];

export interface LaunchAnalysis {
  categories: LaunchCategory[];
  summary: string;
  evidence: string[];
  conditions: string[];
  limitations: string[];
  managedRecommended: boolean;
  windowRecommended: boolean;
  managedReason: string;
  windowReason: string;
}

export interface LaunchCandidate {
  path: string;
  command: string;
  cwd: string;
  port: number | null;
  analysis: LaunchAnalysis;
}
export interface DirectoryScan {
  name: string;
  cwd: string;
  candidates: LaunchCandidate[];
  logs: string[];
  warnings: string[];
}
export type PathKind = "directory" | "program" | "log";

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isLaunchAnalysis(value: unknown): value is LaunchAnalysis {
  if (typeof value !== "object" || value === null) return false;
  const analysis = value as Record<string, unknown>;
  return (
    isStringArray(analysis.categories) &&
    analysis.categories.length > 0 &&
    analysis.categories.every((category) =>
      LAUNCH_CATEGORIES.includes(category as LaunchCategory),
    ) &&
    typeof analysis.summary === "string" &&
    isStringArray(analysis.evidence) &&
    isStringArray(analysis.conditions) &&
    isStringArray(analysis.limitations) &&
    typeof analysis.managedRecommended === "boolean" &&
    typeof analysis.windowRecommended === "boolean" &&
    typeof analysis.managedReason === "string" &&
    typeof analysis.windowReason === "string"
  );
}

export function isDirectoryScan(value: unknown): value is DirectoryScan {
  if (typeof value !== "object" || value === null) return false;
  const scan = value as Record<string, unknown>;
  return (
    typeof scan.name === "string" &&
    typeof scan.cwd === "string" &&
    isStringArray(scan.logs) &&
    isStringArray(scan.warnings) &&
    Array.isArray(scan.candidates) &&
    scan.candidates.every((item: unknown) => {
      if (typeof item !== "object" || item === null) return false;
      const candidate = item as Record<string, unknown>;
      return (
        typeof candidate.path === "string" &&
        typeof candidate.command === "string" &&
        typeof candidate.cwd === "string" &&
        isLaunchAnalysis(candidate.analysis) &&
        (candidate.port === null ||
          (typeof candidate.port === "number" &&
            Number.isInteger(candidate.port) &&
            candidate.port > 0 &&
            candidate.port <= 65535))
      );
    })
  );
}

export function selectedProgram(path: string): LaunchCandidate {
  const split = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  const command = path.toLowerCase().endsWith(".ps1")
    ? `pwsh -NoProfile -File "${path}"`
    : `"${path}"`;
  const end = split === 2 && path[1] === ":" ? split + 1 : split;
  return {
    path,
    command,
    cwd: path.slice(0, end),
    port: null,
    analysis: {
      categories: ["unknown"],
      summary: "已选择文件，尚未确认它是日常启动、维护操作还是日志查看入口。",
      evidence: [],
      conditions: [],
      limitations: ["直接选择文件未分析脚本或使用说明；请核对用途、参数和运行条件。"],
      managedRecommended: false,
      windowRecommended: false,
      managedReason: "缺少持续前台运行及可捕获输出的依据，不能确认适合由 Hub 管理。",
      windowReason: "缺少独立窗口或后台行为的依据，请先查看文件说明。",
    },
  };
}

export function applicationUrl(protocol: string, address: string): string | undefined {
  const trimmed = address.trim();
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `${protocol}${trimmed}`;
}
