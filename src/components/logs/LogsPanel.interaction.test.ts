import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../../state/fixtures";
import { previewLogStatus } from "../../state/logs";
import type { SessionView } from "../../state/session-view";
import type { HighlightRule } from "../../types/ui-preferences";
import LogContentViewer from "./LogContentViewer";
import LogsPanel from "./LogsPanel";

const hooks = vi.hoisted(() => ({ viewing: null as unknown, provenance: "live" }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: () => [
    hooks.viewing,
    (next: unknown) => {
      hooks.viewing = next;
    },
  ],
}));
vi.mock("../../app/useSessionLogs", () => ({
  useSessionLogs: (session: SessionView) => ({
    provenance: hooks.provenance,
    status: previewLogStatus(session),
    runs: [],
    unreadable: [],
    loading: false,
    logActionBusy: false,
    actions: {
      openFile: vi.fn(),
      openFolder: vi.fn(),
      copyPath: vi.fn(),
      saveRunLog: vi.fn(),
      setRecording: vi.fn(),
    },
    cleanup: { busy: false, plan: null, preview: vi.fn(), confirm: vi.fn(), cancel: vi.fn() },
  }),
}));

type Props = { children?: ReactNode; disabled?: boolean; onClick?: () => void };
function nodes(value: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<Props>(value)) return [];
  return [value, ...nodes(value.props.children)];
}
function text(value: ReactNode): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (typeof value === "string" || typeof value === "number") return String(value);
  return isValidElement<Props>(value) ? text(value.props.children) : "";
}
const rules: HighlightRule[] = [
  { id: "error", text: "ERROR", enabled: true, caseSensitive: false, emphasis: "match" },
];
function session(source: "external" | "command" = "command"): SessionView {
  const base = FIXTURE_SESSIONS[0];
  return {
    ...base,
    config: { ...base.config, logging: { mode: "off", source } },
    runtime: {
      ...base.runtime,
      status: "running",
      runId: "service-a",
      logging: { mode: "off", source },
    },
    runs: [],
  };
}
function render(selected: SessionView, active = true) {
  return LogsPanel({ session: selected, active, onNotice: vi.fn(), highlightRules: rules });
}
function openButton(selected: SessionView) {
  const label = selected.runtime.logging.source === "command" ? "打开日志查看" : "查看与搜索";
  const control = nodes(render(selected)).find(
    (node) => node.type === "button" && text(node) === label,
  );
  if (!control) throw new Error("Missing log viewer button");
  return control;
}
function viewer(selected: SessionView, active = true) {
  const node = nodes(render(selected, active)).find((item) => item.type === LogContentViewer);
  if (!node) throw new Error("Missing log viewer");
  return node as ReactElement<Parameters<typeof LogContentViewer>[0]>;
}
beforeEach(() => {
  hooks.viewing = null;
  hooks.provenance = "live";
});

describe("live log panel lifecycle", () => {
  it.each(["external", "command"] as const)(
    "keeps the %s reader mounted across service runs and passes existing highlight rules",
    (source) => {
      const selected = session(source);
      openButton(selected).props.onClick!();
      const first = viewer(selected);
      const restarted = viewer({
        ...selected,
        runtime: { ...selected.runtime, runId: "service-b" },
      });
      const ended = viewer({
        ...selected,
        runtime: { ...selected.runtime, status: "stopped", runId: null },
      });
      expect(first.key).toBe(restarted.key);
      expect(first.key).toBe(ended.key);
      expect(ended.props.highlightRules).toBe(rules);
      expect(ended.props.liveSource).toBe(source === "command" ? "command" : "file");
      expect(viewer(selected, false).props.active).toBe(false);
      ended.props.onClose();
      expect(nodes(render(selected)).some((node) => node.type === LogContentViewer)).toBe(false);
    },
  );

  it("allows viewing a configured file before creation or service startup", () => {
    const selected = session("external");
    selected.runtime.status = "stopped";
    selected.runtime.runId = null;
    expect(openButton(selected).props.disabled).toBe(false);
    hooks.provenance = "preview";
    expect(openButton(selected).props.disabled).toBe(true);
  });

  it("keeps independent command viewing available after failed stop while the launcher owner remains", () => {
    const selected = session();
    selected.runtime = {
      ...selected.runtime,
      status: "error",
      pid: null,
      launch: {
        entryPid: 700,
        entryExitCode: 0,
        entryEnded: true,
        serviceState: "unconfirmed",
        members: [],
        reason: "等待超时",
        waitSeconds: 30,
      },
    };
    expect(openButton(selected).props.disabled).toBe(false);
    selected.runtime.launch!.serviceState = "exited";
    expect(openButton(selected).props.disabled).toBe(true);
    selected.runtime.launch = null;
    expect(openButton(selected).props.disabled).toBe(true);
    selected.runtime.status = "stopped";
    expect(openButton(selected).props.disabled).toBe(true);
  });
});
