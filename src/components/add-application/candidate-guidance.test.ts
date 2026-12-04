import { describe, expect, it } from "vitest";
import { selectedProgram, type LaunchCandidate } from "../../types/discovery";
import {
  candidatePatch,
  candidateRecommended,
  type CandidateFormValues,
} from "./candidate-guidance";

const foreground: LaunchCandidate = {
  ...selectedProgram("D:/app/run.cmd"),
  port: 8080,
  analysis: {
    categories: ["foreground"],
    summary: "等待服务退出",
    evidence: ["run.cmd: python server.py"],
    conditions: [],
    limitations: ["尚未运行验证"],
    managedRecommended: true,
    windowRecommended: false,
    managedReason: "前台进程及输出由 Hub 承接",
    windowReason: "此入口没有独立窗口流程",
  },
};
const current: CandidateFormValues = {
  command: "",
  cwd: "D:/app",
  port: "",
  display: "internal",
  policy: "",
  manageLifecycle: false,
};

describe("candidate guidance", () => {
  it("allows multiple recommendations and no recommendation, without ranking", () => {
    expect(
      [foreground, { ...foreground, path: "D:/app/other.cmd" }].filter((c) =>
        candidateRecommended(c, "managed"),
      ),
    ).toHaveLength(2);
    expect(candidateRecommended(foreground, "window")).toBe(false);
    expect(candidateRecommended(selectedProgram("D:/app/unknown.cmd"), "managed")).toBe(false);
  });

  it.each(["background", "network", "maintenance", "log_viewer", "unknown"] as const)(
    "never promotes %s as a default recommendation",
    (category) => {
      const candidate = {
        ...foreground,
        analysis: { ...foreground.analysis, categories: [category], windowRecommended: true },
      };
      expect(candidateRecommended(candidate, "managed")).toBe(false);
      expect(candidateRecommended(candidate, "window")).toBe(false);
    },
  );

  it("keeps conditional branches out of recommendations", () => {
    const candidate = {
      ...foreground,
      analysis: { ...foreground.analysis, conditions: ["取决于 MODE"] },
    };
    expect(candidateRecommended(candidate, "managed")).toBe(false);
  });

  it("prefills an unchanged form only after explicit application", () => {
    expect(candidatePatch(foreground, "managed", current, new Set())).toMatchObject({
      command: foreground.command,
      cwd: foreground.cwd,
      port: "8080",
      display: "internal",
    });
    expect(candidatePatch(foreground, "window", current, new Set())).toMatchObject({
      display: "window",
      manageLifecycle: false,
    });
  });

  it("preserves manually edited commands, arguments and directories and their dependent settings", () => {
    expect(
      candidatePatch(
        foreground,
        "window",
        { ...current, command: "python local.py --private", cwd: "D:/manual", port: "9000" },
        new Set(["command", "cwd", "port"]),
      ),
    ).toEqual({});
  });

  it("keeps the independent viewer policy when a candidate suggests a standalone window", () => {
    const patch = candidatePatch(
      foreground,
      "window",
      { ...current, policy: "cmd" },
      new Set([
        "policy",
        "logging.command",
        "logging.cwd",
        "launch.behavior",
        "launch.target.args",
      ]),
    );
    expect(patch.display).toBe("window");
    expect(patch).not.toHaveProperty("policy");
    expect({ ...current, policy: "cmd", ...patch }.policy).toBe("cmd");
  });

  it("treats every saved value as manual and keeps logging and lifecycle choices", () => {
    expect(
      candidatePatch(
        foreground,
        "window",
        current,
        new Set(["command", "cwd", "port", "display", "policy", "lifecycle"]),
      ),
    ).toEqual({});
    const patch = candidatePatch(
      foreground,
      "window",
      { ...current, policy: "always", manageLifecycle: true },
      new Set(["policy", "lifecycle"]),
    );
    expect(patch).not.toHaveProperty("display");
    expect(patch).not.toHaveProperty("policy");
    expect(patch).not.toHaveProperty("manageLifecycle");
  });
});
