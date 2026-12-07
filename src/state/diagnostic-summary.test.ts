import { describe, expect, it } from "vitest";
import { FIXTURE_SESSIONS } from "./fixtures";
import { diagnosticSummary } from "./diagnostic-summary";
import { applyResourceCheck } from "./resources";

const service = FIXTURE_SESSIONS[0];

describe("diagnosticSummary", () => {
  it("copies only known runtime facts and leaves absent facts explicit", () => {
    const text = diagnosticSummary(
      {
        ...service,
        config: {
          ...service.config,
          command: "node server.js --token secret",
          logging: { mode: "off", source: "command", command: "echo private-log" },
        },
        runtime: {
          ...service.runtime,
          pid: null,
          runId: null,
          exitCode: null,
          health: null,
          lastError: { operation: "start", message: "SECRET command env log正文" },
        },
      },
      null,
    );

    expect(text).toContain("应用版本：未知");
    expect(text).toContain("PID：未知");
    expect(text).toContain("Run ID：未知");
    expect(text).toContain("退出码：未知");
    expect(text).toContain("健康状态：未知（尚未检查）");
    expect(text).toContain("资源采样：摘要未取得资源采样");
    expect(text).toContain("最近错误：有已知错误");
    expect(text).not.toContain("node server.js");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("private-log");
    expect(text).not.toContain("SECRET command env log正文");
  });

  it("includes the confirmed resource snapshot and its read time", () => {
    const resources = applyResourceCheck({
      sessionId: service.config.id,
      checkedAtMs: Date.UTC(2026, 0, 2, 3, 4, 5),
      treeUnavailable: false,
      members: [{ pid: 18420, role: "own", cpuPercentHundredths: 125, memoryBytes: 2048 }],
    });

    const text = diagnosticSummary(service, "0.4.1", resources);
    expect(text).toContain("应用版本：0.4.1");
    expect(text).toContain("资源采样：1.3% CPU / 2.0 KiB 内存 · 2026-01-02T03:04:05.000Z");
  });
});
