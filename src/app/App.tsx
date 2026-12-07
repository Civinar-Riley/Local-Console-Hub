import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import TitleBar from "../components/title-bar/TitleBar";
import AppUpdateDialog from "../components/app-update/AppUpdateDialog";
import { useAppUpdate } from "./useAppUpdate";
import { useUiPreferences } from "./useUiPreferences";
import { useConfigMaintenance } from "./useConfigMaintenance";
import ConfigMaintenanceDialog from "../components/config-maintenance/ConfigMaintenanceDialog";
import HighlightRulesDialog from "../components/highlight-rules/HighlightRulesDialog";
import type { HighlightRulesTarget } from "../components/highlight-rules/preferences";
import Sidebar from "../components/sidebar/Sidebar";
import SessionHeader from "../components/session-header/SessionHeader";
import { SessionExitNotice } from "../components/session-exit/SessionExitNotice";
import WorkspaceTabs from "../components/workspace/WorkspaceTabs";
import TerminalHost from "../components/terminal/TerminalHost";
import StandalonePanel from "../components/workspace/StandalonePanel";
import LogsPanel from "../components/logs/LogsPanel";
import DetailsPanel from "../components/details/DetailsPanel";
import StatusBar from "../components/status-bar/StatusBar";
import PortsWorkspace from "../components/ports/PortsWorkspace";
import SessionResources from "../components/resources/SessionResources";
import { usePortList } from "../components/ports/usePortList";
import { openableSessionId, type SidebarView } from "../state/ports";
import ConfigDiagnostics from "../components/config-diagnostics/ConfigDiagnostics";
import RelocateApplicationDialog from "../components/config-diagnostics/RelocateApplicationDialog";
import {
  isConfigRelocationPreview,
  type ConfigRelocationPreview,
} from "../types/config-relocation";
import { isConfigMaintenanceResult } from "../types/config-maintenance";
import { sessionErrorMessage } from "../types/runtime";
import AddApplicationDialog from "../components/add-application/AddApplicationDialog";
import RemoveApplicationDialog from "../components/remove-application/RemoveApplicationDialog";
import SaveTerminalDialog from "../components/save-terminal/SaveTerminalDialog";
import OpenChoiceDialog from "../components/open-choice/OpenChoiceDialog";
import PortOccupancyDialog from "../components/port-occupancy/PortOccupancyDialog";
import SceneGroupsDialog from "../components/scene-groups/SceneGroupsDialog";
import SceneRunPanel from "../components/scene-run/SceneRunPanel";
import CommandPalette from "../components/command-palette/CommandPalette";
import { paletteCommands } from "../state/command-palette";
import { opensCommandPalette } from "./command-palette-shortcut";
import RestoreLaunchDialog from "../components/restore-launch/RestoreLaunchDialog";
import { useSceneRun } from "./useSceneRun";
import { sceneSessionGroups } from "../state/scene-groups";
import { sceneReadiness } from "../state/scene-readiness";
import type { SceneAction, SceneItemOutcome } from "../types/scene-run";
import type {
  SceneGroup,
  SceneRunReadinessPreference,
  WorkspaceLayout,
} from "../types/ui-preferences";
import {
  createDefaultWorkspaceLayout,
  requestedSessionId,
  usedLaunchSessionIds,
} from "../state/workspace-layout";
import type { NewApplicationFormDto, SaveTerminalFormDto, SessionConfigDto } from "../types/config";
import type { SessionView } from "../state/session-view";
import {
  availableActions,
  isReady,
  isStandalone,
  liveCounts,
  sidebarSummaryText,
  titlebarSummaryText,
} from "../state/derivations";
import { SESSION_ACTION_LABELS, type SessionAction } from "../state/actions";
import {
  afterOccupancyCheck,
  afterPromptChoice,
  beforeOccupancyCheck,
  describeOccupants,
} from "../state/port-occupancy";
import { DEFAULT_SELECTED_SESSION_ID, FIXTURE_GROUPS } from "../state/fixtures";
import { effectiveHighlightRules } from "../state/highlight-rules";
import { LIVE_GROUPS } from "../state/session-view";
import type { WorkspaceTab } from "../state/view";
import type { ListenerRowDto } from "../types/listen";
import { isPortOccupancyDto, PORT_OCCUPANCY_COMMAND } from "../types/port-occupancy";
import type { OpenChoiceDto, OpenResolutionDto } from "../types/runtime";
import { SESSION_FOCUS_REQUESTED, isSessionFocusRequestedDto } from "../types/tray";
import { SESSION_OPENED, isSessionOpenedDto } from "../types/launch";
import { copyPathToClipboard } from "./clipboard";
import { useBackendPing } from "./useBackendPing";
import { useDisplayAdvice } from "./useDisplayAdvice";
import { useApplicationDiscovery } from "./useApplicationDiscovery";
import { useSessionRegistry } from "./useSessionRegistry";
import { useSessionRetry } from "./useSessionRetry";
import {
  sessionRetryPolicy,
  type SessionRetryPolicy,
  type SessionRetryStartResult,
} from "../state/session-retry";
import { useMediaQuery } from "./useMediaQuery";
import "./App.css";

const NOTICE_TIMEOUT_MS = 4000;
/** Uptime text shows minutes and seconds; a slow tick keeps it fresh without
 * turning the whole shell into a per-second renderer (spec §14). */
const CLOCK_TICK_MS = 5000;

/**
 * The V2 workspace shell (T06 #7, wired to Session Core by T07 #8).
 *
 * Structure per docs/UI_STYLE_GUIDE.md: compact title bar, grouped session
 * sidebar, selected-session workspace (header + 终端/日志/详情 tabs, terminal
 * dominant), minimal status bar.
 *
 * Where the sessions come from is `useSessionRegistry`'s business: the backend's
 * registry when one is answering, the T06 fixture workspace otherwise. Either
 * way the shell renders the same `SessionView` shape, and the lifecycle
 * controls act on Session Core rather than on what the window happens to think.
 *
 * The Logs tab is the one surface that reads further than the view model: it
 * asks Session Core for the session's logging state and run history itself
 * (`useSessionLogs`), because nothing else renders them, and it labels the
 * values it had to fall back to the fixture for (T10).
 */
export default function App() {
  const connection = useBackendPing();
  const appUpdate = useAppUpdate();
  const uiPreferences = useUiPreferences();
  const [highlightRulesTarget, setHighlightRulesTarget] = useState<HighlightRulesTarget | null>(
    null,
  );
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const registry = useSessionRegistry(connection);
  const [configMaintenanceOpen, setConfigMaintenanceOpen] = useState(false);
  const configMaintenance = useConfigMaintenance(
    (result) => registry.adoptConfigReport(result.report),
    (apply) => uiPreferences.importPreferences(apply),
  );
  // The form's own read-only question (#66), kept apart from the session
  // registry because a launch method that has not been saved is not a session.
  const recommendDisplay = useDisplayAdvice();
  const discovery = useApplicationDiscovery();
  const sessions = registry.sessions;

  // Keep the raw deep-link id. It must survive the preview-to-backend handoff;
  // filtering it against fixture ids would discard a real backend session.
  const initialHashSessionId =
    typeof window === "undefined" ? null : requestedSessionId(window.location.hash);
  const selectionIntent = useRef(initialHashSessionId === null ? 0 : 1);
  const initialHashWasExplicit = initialHashSessionId !== null;
  const [selectedId, setSelectedId] = useState(
    () => initialHashSessionId ?? DEFAULT_SELECTED_SESSION_ID,
  );
  const [tab, setTab] = useState<WorkspaceTab>("terminal");
  const [query, setQuery] = useState("");
  const [railView, setRailView] = useState<SidebarView>("sessions");
  const [notice, setNoticeText] = useState<string | null>(null);
  /**
   * When `notice` was last set. The status bar composes it against the
   * registry's action errors by recency: a failure stops covering the screen
   * the moment a newer piece of feedback exists, whatever surface produced it.
   */
  const [noticeAt, setNoticeAt] = useState(0);
  const setNotice = useCallback((message: string) => {
    setNoticeText(message);
    setNoticeAt(Date.now());
  }, []);
  const [relocationPreview, setRelocationPreview] = useState<ConfigRelocationPreview | null>(null);
  const [relocationBusy, setRelocationBusy] = useState(false);
  const beginRelocation = async (item: { index: number; sessionId?: string }) => {
    if (!registry.live || relocationBusy || configMaintenance.busy || !item.sessionId) return;
    setRelocationBusy(true);
    try {
      const raw = await invoke<unknown>("preview_config_relocation", {
        index: item.index,
        sessionId: item.sessionId,
      });
      if (!isConfigRelocationPreview(raw))
        throw new Error("目录修复预览格式无效，请重新加载配置诊断。");
      setRelocationPreview(raw);
    } catch (reason) {
      setNotice(sessionErrorMessage(reason));
    } finally {
      setRelocationBusy(false);
    }
  };
  const persistedLayout = uiPreferences.preferences.layout ?? createDefaultWorkspaceLayout();
  const [layoutDraft, setLayoutDraft] = useState<WorkspaceLayout>(persistedLayout);
  const layoutDraftRef = useRef(layoutDraft);
  const persistedLayoutRef = useRef(JSON.stringify(persistedLayout));
  const [restoreLaunchIds, setRestoreLaunchIds] = useState<string[] | null>(null);
  const launchVisitStartedRef = useRef(false);
  const visitLaunchIdsRef = useRef<string[] | null>(null);
  const savedSelectionAppliedRef = useRef(false);

  useEffect(() => {
    if (uiPreferences.saving > 0) return;
    const serialized = JSON.stringify(persistedLayout);
    if (serialized === persistedLayoutRef.current) return;
    persistedLayoutRef.current = serialized;
    layoutDraftRef.current = persistedLayout;
    setLayoutDraft(persistedLayout);
  }, [persistedLayout, uiPreferences.saving]);

  if (restoreLaunchIds === null && uiPreferences.loaded && uiPreferences.readError === null) {
    setRestoreLaunchIds([...persistedLayout.lastLaunchSessionIds]);
  }

  const saveLayout = uiPreferences.saveLayout;
  const persistLayoutPatch = useCallback(
    (patch: Partial<WorkspaceLayout>) => {
      const next = { ...layoutDraftRef.current, ...patch };
      layoutDraftRef.current = next;
      setLayoutDraft(next);
      if (typeof saveLayout !== "function") return;
      void saveLayout(patch).then((result) => {
        if (!result.ok) setNotice(result.message ?? "布局保存失败");
      });
    },
    [setNotice, saveLayout],
  );

  const [now, setNow] = useState(() => new Date());
  const narrow = useMediaQuery("(max-width: 767px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const ports = usePortList(
    railView,
    connection.state === "connected",
    sessions.map((session) => ({ id: session.config.id, name: session.config.name })),
    now.getTime(),
  );
  const [focusRequest, setFocusRequest] = useState(0);
  const [dismissedRetryRuns, setDismissedRetryRuns] = useState<ReadonlySet<string>>(new Set());
  /** Whether the "添加应用" form is open (#64). */
  const [addApplicationOpen, setAddApplicationOpen] = useState(false);
  /** The configured application whose launch configuration is being edited. */
  const [editApplicationTarget, setEditApplicationTarget] = useState<SessionConfigDto | null>(null);
  /** The terminal whose launch configuration is being saved (#65). */
  const [removeApplicationTarget, setRemoveApplicationTarget] = useState<SessionConfigDto | null>(
    null,
  );
  const [saveTerminalTarget, setSaveTerminalTarget] = useState<SessionConfigDto | null>(null);
  /**
   * The question an open raised, and the session it is about (#67).
   *
   * Held with the id rather than read from the selection when the user
   * answers: the workspace can move under an open dialog, and associating the
   * instance with whichever session happened to be selected afterwards would
   * associate the wrong entry.
   */
  const [openChoice, setOpenChoice] = useState<{
    sessionId: string;
    sessionName: string;
    choice: OpenChoiceDto;
  } | null>(null);
  /**
   * Who holds the configured port, asked before a start (#99).
   *
   * Held with the id rather than read from the selection when the user
   * answers: the workspace can move under an open dialog.
   */
  const [occupancyPrompt, setOccupancyPrompt] = useState<{
    sessionId: string;
    sessionName: string;
    port: number;
    mode: "occupied" | "unreadable";
    rows: ListenerRowDto[];
  } | null>(null);
  const occupancyChecks = useRef(new Set<string>());
  const registryRef = useRef(registry);
  useLayoutEffect(() => {
    registryRef.current = registry;
  }, [registry]);
  const recordSuccessfulLaunch = useCallback(
    (sessionId: string, savedTemporary = false) => {
      const session = registryRef.current.sessions.find((item) => item.config.id === sessionId);
      if (!savedTemporary && (!session || session.config.temporary === true)) return;
      const nextIds = launchVisitStartedRef.current
        ? usedLaunchSessionIds(
            visitLaunchIdsRef.current ?? [],
            sessionId,
            registryRef.current.sessions,
          )
        : usedLaunchSessionIds(null, sessionId, registryRef.current.sessions);
      visitLaunchIdsRef.current = nextIds;
      launchVisitStartedRef.current = true;
      persistLayoutPatch({ lastLaunchSessionIds: nextIds });
    },
    [persistLayoutPatch],
  );

  const selectSession = useCallback(
    (sessionId: string, focus = false) => {
      selectionIntent.current += 1;
      setSelectedId(sessionId);
      if (focus) setFocusRequest((request) => request + 1);
      persistLayoutPatch({ selectedSessionId: sessionId });
      if (focus) setTab("terminal");
      setRailView("sessions");
      setDrawerOpen(false);
    },
    [persistLayoutPatch],
  );

  // Keep the whole confirmation chain exclusive, including backend reads that
  // have not produced a dialog yet. A group and a manual start share two slots.
  const manualStartBusy = useRef(false);
  const sceneActive = useRef(false);
  const sceneCancelled = useRef(false);
  const restoreRunIds = useRef<ReadonlySet<string>>(new Set());
  const occupancyAnswer = useRef<((proceed: boolean) => void) | null>(null);
  const openAnswer = useRef<((resolution: OpenResolutionDto | null) => void) | null>(null);
  const [sceneGroupsOpen, setSceneGroupsOpen] = useState(false);
  const [sceneGroupsSaving, setSceneGroupsSaving] = useState(false);
  const [sceneGroupsError, setSceneGroupsError] = useState<string | null>(null);
  const [restoreLaunchOpen, setRestoreLaunchOpen] = useState(false);

  const retryEventKeys = useRef(new Set<string>());
  const retryPolicyFor = (session: SessionView): SessionRetryPolicy | null =>
    sessionRetryPolicy(session.config, session.runtime);
  const retryConfigChangeReason = (sessionId: string, fingerprint: string): string | null => {
    const session = registryRef.current.sessions.find((item) => item.config.id === sessionId);
    if (!registryRef.current.live) return "后端已断开，本轮自动重试已取消";
    if (!session) return "会话已移除，本轮自动重试已取消";
    if (JSON.stringify(session.config) !== fingerprint) return "会话配置已更改，本轮自动重试已取消";
    if (retryPolicyFor(session) === null) return "自动重试配置已关闭或不再适用";
    return null;
  };
  const retryCanProceed = (
    sessionId: string,
    runId: string,
    fingerprint: string,
  ): string | null => {
    const changed = retryConfigChangeReason(sessionId, fingerprint);
    if (changed !== null) return changed;
    const session = registryRef.current.sessions.find((item) => item.config.id === sessionId);
    if (
      !session ||
      session.runtime.runId !== runId ||
      session.runtime.termination?.kind !== "unexpected"
    )
      return "当前运行已改变，本轮自动重试已失效";
    if (["running", "starting", "stopping"].includes(session.runtime.status))
      return "会话已经运行或正在启停，本轮自动重试已取消";
    if (
      manualStartBusy.current ||
      sceneActive.current ||
      occupancyPrompt !== null ||
      openChoice !== null ||
      occupancyChecks.current.size > 0 ||
      sceneGroupsOpen ||
      registryRef.current.pendingLifecycleActions.has(sessionId) ||
      registryRef.current.closingSessionIds.has(sessionId)
    ) {
      return "另一个会话操作或确认正在进行，本轮自动重试已取消";
    }
    return null;
  };
  const retrySourceStillValid = (sessionId: string, runId: string, fingerprint: string) => {
    if (retryConfigChangeReason(sessionId, fingerprint) !== null) return false;
    const session = registryRef.current.sessions.find((item) => item.config.id === sessionId);
    return (
      session?.runtime.runId === runId &&
      session.runtime.termination?.kind === "unexpected" &&
      !sceneActive.current
    );
  };
  async function startRetryAttempt(
    sessionId: string,
    runId: string,
    isCurrent: () => boolean,
    onCancel: (cancel: () => void) => void,
  ): Promise<SessionRetryStartResult> {
    const session = registryRef.current.sessions.find((item) => item.config.id === sessionId);
    const policy = session && retryPolicyFor(session);
    if (
      !session ||
      !policy ||
      !isCurrent() ||
      !retrySourceStillValid(sessionId, runId, policy.fingerprint)
    ) {
      return { ok: false, cancelled: true, message: "重试前会话状态或配置已改变" };
    }
    if (
      manualStartBusy.current ||
      sceneActive.current ||
      occupancyPrompt !== null ||
      openChoice !== null
    ) {
      return { ok: false, cancelled: true, message: "另一个操作正在进行，本轮自动重试已取消" };
    }

    manualStartBusy.current = true;
    const stillValid = () =>
      isCurrent() && retrySourceStillValid(sessionId, runId, policy.fingerprint);
    try {
      const current = registryRef.current.sessions.find((item) => item.config.id === sessionId);
      if (!current) return { ok: false, cancelled: true, message: "会话已移除" };
      const step = beforeOccupancyCheck({
        live: registryRef.current.live,
        port: current.config.port,
        status: current.runtime.status,
      });
      if (step.kind === "preview") return { ok: false, cancelled: true, message: "后端已断开" };
      if (step.kind === "check") {
        const port = current.config.port!;
        let prompt: {
          sessionId: string;
          sessionName: string;
          port: number;
          mode: "occupied" | "unreadable";
          rows: ListenerRowDto[];
        } | null = null;
        try {
          const raw = await invoke<unknown>(PORT_OCCUPANCY_COMMAND, { sessionId });
          if (!stillValid())
            return { ok: false, cancelled: true, message: "端口检查期间运行或配置已改变" };
          const follow = isPortOccupancyDto(raw)
            ? afterOccupancyCheck(raw)
            : ({ kind: "prompt", mode: "unreadable" } as const);
          if (follow.kind === "prompt") {
            prompt = {
              sessionId,
              sessionName: current.config.name,
              port: isPortOccupancyDto(raw) ? (raw.port ?? port) : port,
              mode: follow.mode,
              rows: follow.mode === "occupied" ? follow.rows : [],
            };
          }
        } catch {
          if (!stillValid())
            return { ok: false, cancelled: true, message: "端口检查期间运行或配置已改变" };
          prompt = {
            sessionId,
            sessionName: current.config.name,
            port,
            mode: "unreadable",
            rows: [],
          };
        }
        if (prompt !== null) {
          const question = prompt;
          const proceed = await new Promise<boolean>((resolve) => {
            const answer = (value: boolean) => resolve(value);
            occupancyAnswer.current = answer;
            setOccupancyPrompt(question);
            onCancel(() => {
              if (occupancyAnswer.current === answer) {
                occupancyAnswer.current = null;
                setOccupancyPrompt(null);
              }
              answer(false);
            });
          });
          if (!proceed) return { ok: false, cancelled: true, message: "已取消端口确认" };
          if (!stillValid())
            return { ok: false, cancelled: true, message: "确认期间运行或配置已改变" };
        }
      }
      if (!stillValid()) return { ok: false, cancelled: true, message: "启动前运行或配置已改变" };
      let result = await registryRef.current.activateWithResult(sessionId);
      while (result.ok && result.outcome.choice !== undefined) {
        if (!stillValid())
          return { ok: false, cancelled: true, message: "实例确认期间运行或配置已改变" };
        const choice = result.outcome.choice;
        const resolution = await new Promise<OpenResolutionDto | null>((resolve) => {
          const answer = (value: OpenResolutionDto | null) => resolve(value);
          openAnswer.current = answer;
          setOpenChoice({ sessionId, sessionName: current.config.name, choice });
          onCancel(() => {
            if (openAnswer.current === answer) {
              openAnswer.current = null;
              setOpenChoice(null);
            }
            answer(null);
          });
        });
        if (resolution === null) return { ok: false, cancelled: true, message: "已取消实例选择" };
        if (!stillValid())
          return { ok: false, cancelled: true, message: "确认期间运行或配置已改变" };
        result = await registryRef.current.resolveOpenWithResult(sessionId, resolution);
      }
      if (!isCurrent()) return { ok: false, cancelled: true, message: "本轮自动重试已取消" };
      if (!result.ok) return { ok: false, message: result.message };
      if (!result.outcome.started) {
        return { ok: false, cancelled: true, message: "已选择现有实例，不继续自动重试" };
      }
      const nextRunId = result.outcome.runtime.runId;
      if (typeof nextRunId !== "string" || nextRunId.length === 0) {
        return { ok: false, message: "启动结果没有新的 runId" };
      }
      return { ok: true, runId: nextRunId };
    } finally {
      manualStartBusy.current = false;
    }
  }
  const retry = useSessionRetry({
    canProceed: retryCanProceed,
    configChangeReason: retryConfigChangeReason,
    start: startRetryAttempt,
    onChange: () => {},
  });
  const retryRef = useRef(retry);
  useLayoutEffect(() => {
    retryRef.current = retry;
  }, [retry]);

  useEffect(() => {
    if (!registry.live) {
      retryRef.current.cancelAll();
      retryEventKeys.current.clear();
      return;
    }
    retryRef.current.reconnect();
    for (const runtime of registry.observedRuntimeEvents) {
      const key = `${runtime.sessionId}\u0000${runtime.runId ?? "none"}\u0000${runtime.termination?.kind ?? "none"}\u0000${runtime.status}`;
      if (retryEventKeys.current.has(key)) continue;
      retryEventKeys.current.add(key);
      const session = registry.sessions.find((item) => item.config.id === runtime.sessionId);
      const policy = session ? retryPolicyFor(session) : null;
      retryRef.current.observe(runtime.sessionId, runtime, policy);
    }
    retryRef.current.validate();
  }, [registry.live, registry.observedRuntimeEvents, registry.sessions]);

  useEffect(
    () => () => {
      sceneCancelled.current = true;
      occupancyAnswer.current?.(false);
      openAnswer.current?.(null);
    },
    [],
  );

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => {
      setNoticeText(null);
      // The timestamp goes with it: an expired notice stops being the newest
      // feedback, so a still-unresolved action error takes the line back.
      setNoticeAt(0);
    }, NOTICE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  /**
   * Put the workspace on one session and the keyboard in its terminal.
   *
   * The three steps "新建 PowerShell" takes (#62), named so the two other
   * callers can take them too: a launch request that made a terminal (#63) and
   * a click on a tray row. All three mean "show me this one" — a user who
   * asked for a shell and got a window showing something else has not been
   * answered, and a tray row whose terminal the keyboard is not in is a look
   * that costs a second click.
   */
  const showSession = useCallback(
    (sessionId: string) => {
      selectSession(sessionId, true);
    },
    [selectSession],
  );

  const openPortSession = useCallback(
    (sessionId: string) => {
      selectSession(sessionId);
    },
    [selectSession],
  );

  /**
   * "Show me this session" — two requests, from two places, doing two things.
   *
   * A click on a tray row (T09 #10) is a request to *look at* a session: it
   * arrives as a selection and returns the rail to the sessions workspace — no
   * lifecycle command is implied and the content tab is preserved. A session
   * name the workspace cannot resolve falls back to the derived selection
   * exactly as a stale deep link does.
   *
   * A launch request that made a terminal (#63) asks for more, because the
   * user clicked their own PowerShell entry: the new terminal has to be showing
   * and holding the keyboard, or the entry did not do what it says. That one
   * arrives as `session-opened` and goes through `showSession`.
   *
   * The read beside the listeners is what a *cold start* needs. A shortcut that
   * starts the Hub is answered while the page is still loading, so its event is
   * published to a window with no listener yet; the backend keeps the ask
   * (`take_launch_focus`) and this reads it once, **after** subscribing — so a
   * request that arrives between the two is delivered by the event, and one
   * that arrived before is found here. A request caught by both halves shows
   * the same session twice, which is what showing it once means.
   *
   * Only registered once a backend answers. A tray exists only in the desktop
   * app, and in the browser preview there is no IPC channel to listen on — the
   * same reason `useSessionRegistry` registers its own listener there and
   * nowhere else.
   */
  useEffect(() => {
    if (connection.state !== "connected") return;
    const subscription = Promise.all([
      listen<unknown>(SESSION_FOCUS_REQUESTED, (event) => {
        if (isSessionFocusRequestedDto(event.payload)) {
          openPortSession(event.payload.sessionId);
        }
      }),
      listen<unknown>(SESSION_OPENED, (event) => {
        if (isSessionOpenedDto(event.payload)) {
          showSession(event.payload.sessionId);
        }
      }),
    ]);
    const focusReadIntent = selectionIntent.current;
    void subscription
      .then(() => invoke<unknown>("take_launch_focus"))
      .then((pending) => {
        // A cold-start focus read is asynchronous. A later tray event or user
        // click wins over the older answer instead of being overwritten by it.
        if (typeof pending === "string" && selectionIntent.current === focusReadIntent) {
          showSession(pending);
        }
      })
      // A window that cannot read this is still a usable window: the event
      // above is what a running Hub uses, and this is only the cold-start half.
      .catch(() => {});
    return () => {
      void subscription.then((unlisten) => {
        for (const stop of unlisten) stop();
      });
    };
  }, [connection.state, showSession, openPortSession]);

  useEffect(() => {
    if (
      savedSelectionAppliedRef.current ||
      uiPreferences.loaded === false ||
      uiPreferences.readError !== null ||
      registry.source !== "backend"
    ) {
      return;
    }
    if (initialHashWasExplicit || selectionIntent.current > 0) {
      savedSelectionAppliedRef.current = true;
      return;
    }
    const saved = persistedLayout.selectedSessionId;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled || savedSelectionAppliedRef.current || selectionIntent.current > 0) return;
      savedSelectionAppliedRef.current = true;
      if (saved !== null) setSelectedId(saved);
    });
    return () => {
      cancelled = true;
    };
  }, [
    initialHashWasExplicit,
    persistedLayout.selectedSessionId,
    registry.source,
    uiPreferences.loaded,
    uiPreferences.readError,
  ]);

  const groups = useMemo(
    () =>
      sceneSessionGroups(
        sessions,
        uiPreferences.preferences.groups ?? [],
        registry.source === "backend" ? LIVE_GROUPS : FIXTURE_GROUPS,
        query,
      ),
    [sessions, uiPreferences.preferences.groups, registry.source, query],
  );

  // The selection is derived rather than repaired. The workspace can change
  // under it — a deep link naming a fixture session, then a backend whose
  // config has no such id — and the honest rendering of "that session is not
  // here" is the first one that is, not a header for a session the rail cannot
  // show. `selectedId` keeps whatever the user last chose, so a session that
  // comes back is still selected.
  const selected = sessions.find((session) => session.config.id === selectedId) ?? sessions[0];
  const restoreCandidates = (restoreLaunchIds ?? []).map((id) => {
    const session = sessions.find((item) => item.config.id === id);
    return {
      id,
      name: session?.config.name ?? id,
      available: session !== undefined && session.config.temporary !== true,
      running: session?.runtime.status === "running",
    };
  });
  const selectedHighlightSessionId = selected?.config.id;
  const selectedRetry = selected ? retry.notices.get(selected.config.id) : undefined;
  const selectedTermination = selected?.runtime.termination;
  const showExitTermination =
    selectedTermination?.kind === "unexpected" ||
    selectedTermination?.kind === "unconfirmed" ||
    selectedTermination?.kind === "failed";
  const selectedRetryPolicy = selected ? retryPolicyFor(selected) : null;
  const exitRunKey =
    selected && showExitTermination
      ? `${selected.config.id}\u0000${selected.runtime.runId ?? "none"}`
      : null;
  const exitNoticeState =
    selectedRetry?.phase === "waiting"
      ? "waiting"
      : selectedRetry?.phase === "starting"
        ? "starting"
        : selectedRetry?.phase === "monitoring"
          ? "running"
          : selectedRetry?.phase === "cancelled"
            ? "cancelled"
            : selectedRetry?.phase === "exhausted"
              ? "exhausted"
              : selectedRetryPolicy === null
                ? "disabled"
                : "failed";
  const exitNoticeDetail =
    selectedRetry?.reason ??
    (selectedRetryPolicy !== null &&
    selectedRetry === undefined &&
    selectedTermination?.kind === "unexpected"
      ? "这是连接时读取到的既有退出；本次连接没有新退出事件，因此未自动启动重试。"
      : selectedTermination?.kind === "unconfirmed"
        ? "服务退出状态未确认，不会触发自动重试。"
        : selectedTermination?.kind === "failed"
          ? "运行以失败状态结束；只有已确认的自然非零退出才会触发自动重试。"
          : undefined);
  const exitNoticeDismissed = exitRunKey !== null && dismissedRetryRuns.has(exitRunKey);
  const { preferences: uiPreferenceData, temporarySessions } = uiPreferences;
  const highlightRules = useMemo(() => {
    if (selectedHighlightSessionId === undefined) return [];
    const overrides =
      temporarySessions[selectedHighlightSessionId] ??
      uiPreferenceData.sessions[selectedHighlightSessionId];
    return effectiveHighlightRules(uiPreferenceData, selectedHighlightSessionId, overrides);
  }, [selectedHighlightSessionId, uiPreferenceData, temporarySessions]);
  const counts = useMemo(() => liveCounts(sessions), [sessions]);
  const diagnosticSessionCount = sessions.length;
  // The registry's action error speaks until something newer happens: an
  // error reported after the last notice keeps the line, and any notice the
  // user earns afterwards — a copy, a save, a log action — takes it back. A
  // tie goes to the error, which is also the case when no notice has been
  // set yet (`noticeAt` is 0).
  const statusNotice =
    registry.error !== null && noticeAt <= registry.errorAt
      ? registry.error
      : registry.loading && !registry.initializationError
        ? "正在同步会话…"
        : (notice ??
          (uiPreferences.readError === null
            ? null
            : `高亮偏好读取失败：${uiPreferences.readError}`));

  /** Preview mode: actions render from the real lifecycle rules but perform
   * nothing, because there is no run behind them to act on. */
  const onPreviewAction = (label: string) => {
    setNotice(`预览模式 ·「${label}」需要连接到后端`);
  };

  /**
   * "新建 PowerShell" (#62): create, select and focus, in one gesture.
   *
   * Nothing is asked for first — no form, no dialog, no default session to
   * copy. The backend resolves the shell (`pwsh`, else Windows PowerShell),
   * opens it in the user's home directory and answers with the new session's
   * id; the workspace selects it and the terminal takes the keyboard, so the
   * next keystroke is already a command (stories 6–8).
   *
   * A failure is a message, not a row: the backend withdraws a terminal it
   * could not start, and what is left is the reason — a shell that is not on
   * this machine, or a directory that is not there (story 17).
   *
   * This is the same terminus as the shortcut's request (#63): both end in
   * `showSession`, so a terminal made by the button and one made by the user's
   * own PowerShell entry are shown the same way.
   */
  const onCreateTerminal = () => {
    if (!registry.live) {
      onPreviewAction(SESSION_ACTION_LABELS["new-session"]);
      return;
    }
    const createIntent = ++selectionIntent.current;
    void registry.createTerminal().then((sessionId) => {
      if (sessionId === null || selectionIntent.current !== createIntent) return;
      showSession(sessionId);
    });
  };

  /**
   * "添加应用" (#64): a form, then a saved launch configuration.
   *
   * A preview workspace has no backend to save to and no file to save into, so
   * the entry says that instead of opening a form whose save could only fail.
   * The dialog itself stays open on a refusal — the user's input is the thing
   * they need to fix, and closing would throw it away (story 31).
   */
  const onOpenAddApplication = () => {
    if (!registry.live) {
      onPreviewAction("添加应用");
      return;
    }
    setAddApplicationOpen(true);
    setDrawerOpen(false);
  };

  const onAddApplication = async (form: NewApplicationFormDto) => {
    // The answer goes back untouched on a refusal, so the dialog places the
    // message on the field the backend named; a success closes the form and
    // selects what was added.
    const result = await registry.addApplication(form);
    if (result.ok) {
      setAddApplicationOpen(false);
      selectSession(result.sessionId);
      setTab("terminal");
      setNotice(`已保存「${form.name}」，下次打开 Hub 仍然可用`);
    }
    return result;
  };

  /**
   * "编辑应用": the same form, opened on the selected entry's saved values.
   *
   * The target is captured rather than read from the selection on submit — the
   * workspace can move under an open dialog, and saving whichever session
   * happened to be selected afterwards would edit the wrong entry.
   */
  const onOpenEditApplication = (sessionId: string) => {
    if (!registry.live) {
      onPreviewAction(SESSION_ACTION_LABELS["edit-application"]);
      return;
    }
    const target = sessions.find((session) => session.config.id === sessionId);
    if (target !== undefined) setEditApplicationTarget(target.config);
  };

  const onUpdateApplication = async (form: NewApplicationFormDto) => {
    if (editApplicationTarget === null) {
      return { ok: false as const, message: "没有正在编辑的应用" };
    }
    const result = await registry.updateApplication(editApplicationTarget.id, form);
    if (result.ok) {
      setEditApplicationTarget(null);
      setNotice(`已保存「${form.name}」的修改`);
    }
    return result;
  };

  /**
   * "保存启动配置" (#65): a name, then a saved launch configuration.
   *
   * The launch method is not on the form — it is what the terminal is already
   * running — so the only thing asked for is what the Hub cannot know. The
   * dialog stays open on a refusal, exactly as the add-application one does,
   * because the input is what the user needs to fix (story 31).
   *
   * The row is not selected from here: it is the row the user was already
   * looking at, and the save arrives as the same session with a new
   * configuration, so there is nothing to move the selection to.
   */
  const onOpenSaveTerminal = () => {
    if (!registry.live) {
      onPreviewAction(SESSION_ACTION_LABELS["save-config"]);
      return;
    }
    setSaveTerminalTarget(selected.config);
  };

  /**
   * What a session control was asked for.
   *
   * Every one of these but two is a named Session Core operation (T08 #9 added
   * the two "open" actions); a new session needs a config writer that does not
   * exist yet, so it says so rather than being a button that appears to work.
   *
   * 复制路径 is the other exception, and the only action that reads nothing from
   * the backend: the path is already in the config this header renders. It is
   * answered before the connection check so the preview workspace can serve it
   * too — what it copies is exactly what the metadata line is showing. The gate
   * that matters is `availableActions`': a session with no `cwd` is never
   * offered the control.
   */
  /**
   * Open a session, and say what happened to an application's own window.
   *
   * `activate` answers with the window step as well as the lifecycle one
   * (#66), and the step is the only thing here the events do not repeat: an
   * application that is running with no window to bring forward, or a Windows
   * refusal, is reported once and nowhere else. Everything else about the open
   * still arrives as a session event.
   */
  /** The name of a session by id, for a dialog that outlives the selection. */
  const configNameOf = (sessionId: string): string =>
    sessions.find((session) => session.config.id === sessionId)?.config.name ?? sessionId;

  const sceneEligibility = (sessionId: string, action: SceneAction): SceneItemOutcome | null => {
    const current = registryRef.current;
    const session = current.sessions.find((item) => item.config.id === sessionId);
    if (!current.live) return { status: "failed", message: "尚未连接到后端" };
    if (!session) return { status: "skipped", message: "会话已不存在" };
    if (session.config.temporary) return { status: "skipped", message: "临时终端不参与场景操作" };
    if (
      current.pendingLifecycleActions.has(sessionId) ||
      current.closingSessionIds.has(sessionId)
    ) {
      return { status: "skipped", message: "已有会话操作正在进行" };
    }
    const { config, runtime } = session;
    const allowed = availableActions(config, runtime);
    if (action === "start") {
      if (runtime.status === "running" || runtime.status === "starting") {
        return { status: "skipped", message: "已运行或正在启动", alreadyRunning: true };
      }
      if (!allowed.start)
        return { status: "skipped", message: "当前状态不能启动，请先处理正在停止或尚未结束的运行" };
    } else {
      if (config.lifecycle !== "managed" || runtime.external) {
        return { status: "skipped", message: "Hub 不负责结束此应用的进程" };
      }
      if (!allowed.stop || allowed.stopDisabled) {
        return { status: "skipped", message: "当前无需停止或已有启停操作正在进行" };
      }
    }
    return null;
  };

  const executeSceneItem = async (
    sessionId: string,
    action: SceneAction,
  ): Promise<SceneItemOutcome> => {
    const cancelled = (): SceneItemOutcome => ({
      status: "cancelled",
      message: "已取消，后续操作不再执行",
    });
    if (sceneCancelled.current) return cancelled();
    if (action === "start" && restoreRunIds.current.has(sessionId)) {
      const current = registryRef.current.sessions.find((item) => item.config.id === sessionId);
      if (
        current !== undefined &&
        registryRef.current.live &&
        current.config.temporary !== true &&
        current.runtime.status === "running" &&
        !registryRef.current.pendingLifecycleActions.has(sessionId) &&
        !registryRef.current.closingSessionIds.has(sessionId)
      ) {
        recordSuccessfulLaunch(sessionId);
        return { status: "success", message: "已运行，将复用" };
      }
    }
    const ineligible = sceneEligibility(sessionId, action);
    if (ineligible) return ineligible;
    if (action === "stop") {
      const result = await registryRef.current.stopWithResult(sessionId);
      return result.ok
        ? { status: "success", message: "已停止" }
        : { status: "failed", message: result.message };
    }

    const session = registryRef.current.sessions.find((item) => item.config.id === sessionId)!;
    const sessionName = session.config.name;
    const step = beforeOccupancyCheck({
      live: registryRef.current.live,
      port: session.config.port,
      status: session.runtime.status,
    });
    if (step.kind === "check") {
      const port = session.config.port!;
      let prompt: NonNullable<typeof occupancyPrompt> | null = null;
      try {
        const raw = await invoke<unknown>(PORT_OCCUPANCY_COMMAND, { sessionId });
        const follow = isPortOccupancyDto(raw)
          ? afterOccupancyCheck(raw)
          : ({ kind: "prompt", mode: "unreadable" } as const);
        if (follow.kind === "prompt") {
          prompt = {
            sessionId,
            sessionName,
            port: isPortOccupancyDto(raw) ? (raw.port ?? port) : port,
            mode: follow.mode,
            rows: follow.mode === "occupied" ? follow.rows : [],
          };
        }
      } catch {
        prompt = { sessionId, sessionName, port, mode: "unreadable", rows: [] };
      }
      if (sceneCancelled.current) return cancelled();
      if (prompt !== null) {
        const question = prompt;
        const proceed = await new Promise<boolean>((resolve) => {
          occupancyAnswer.current = resolve;
          setOccupancyPrompt(question);
        });
        occupancyAnswer.current = null;
        if (!proceed || sceneCancelled.current) return cancelled();
      }
    }
    // A user may have left a question open while a tray action changed the run.
    if (sceneCancelled.current) return cancelled();
    const changed = sceneEligibility(sessionId, action);
    if (changed) return changed;
    let result = await registryRef.current.activateWithResult(sessionId);
    while (result.ok && result.outcome.choice !== undefined) {
      if (sceneCancelled.current) return cancelled();
      const choice = result.outcome.choice;
      const resolution = await new Promise<OpenResolutionDto | null>((resolve) => {
        openAnswer.current = resolve;
        setOpenChoice({ sessionId, sessionName, choice });
      });
      openAnswer.current = null;
      if (resolution === null || sceneCancelled.current) return cancelled();
      const changed = sceneEligibility(sessionId, action);
      if (changed) return changed;
      result = await registryRef.current.resolveOpenWithResult(sessionId, resolution);
    }
    if (!result.ok) return { status: "failed", message: result.message };
    recordSuccessfulLaunch(sessionId);
    return {
      status: "success",
      runId: result.outcome.runtime.runId ?? undefined,
      message:
        result.outcome.window?.notice ??
        (result.outcome.started ? "已启动" : "已启动或关联已有实例"),
    };
  };

  const sceneRun = useSceneRun({
    getSession: (id) => registryRef.current.sessions.find((session) => session.config.id === id),
    execute: executeSceneItem,
    checkReadiness: (id, runId) =>
      sceneReadiness(
        registryRef.current.sessions.find((session) => session.config.id === id),
        runId,
      ),
  });

  const cancelScene = () => {
    sceneCancelled.current = true;
    sceneRun.cancel();
    // Submitted commands finish with their real answer. Only an unanswered
    // question can cancel the current item before a command is sent.
    if (occupancyAnswer.current !== null) {
      const answer = occupancyAnswer.current;
      occupancyAnswer.current = null;
      setOccupancyPrompt(null);
      answer(false);
    }
    if (openAnswer.current !== null) {
      const answer = openAnswer.current;
      openAnswer.current = null;
      setOpenChoice(null);
      answer(null);
    }
  };

  const openRestoreLaunch = () => {
    if (!registry.live) {
      onPreviewAction("恢复上次启动项");
      return;
    }
    if (!uiPreferences.loaded || uiPreferences.loading || uiPreferences.readError !== null) {
      setNotice(uiPreferences.readError ?? "正在读取已保存的恢复启动项，请稍后重试");
      return;
    }
    if (
      sceneActive.current ||
      sceneRun.run?.running ||
      manualStartBusy.current ||
      occupancyPrompt !== null ||
      openChoice !== null
    ) {
      setNotice("请先完成当前确认或组操作");
      return;
    }
    setRestoreLaunchOpen(true);
    setDrawerOpen(false);
  };

  const confirmRestoreLaunch = (sessionIds: string[]) => {
    setRestoreLaunchOpen(false);
    if (sessionIds.length === 0) return;
    if (sceneActive.current || sceneRun.run?.running) {
      setNotice("请先等待当前组操作结束，或取消后续操作");
      return;
    }
    for (const sessionId of sessionIds) {
      retry.cancel(sessionId, "手动恢复启动项使本轮自动重试失效");
    }
    restoreRunIds.current = new Set(sessionIds);
    sceneActive.current = true;
    sceneCancelled.current = false;
    setDrawerOpen(false);
    void sceneRun
      .start({ groupId: "restore-launch", groupName: "恢复上次启动项", sessionIds }, "start")
      .finally(() => {
        restoreRunIds.current = new Set();
        sceneActive.current = false;
      });
  };

  const onGroupAction = (groupId: string, action: SceneAction) => {
    if (sceneActive.current || sceneRun.run?.running) {
      setNotice("请先等待当前组操作结束，或取消后续操作");
      return;
    }
    if (
      manualStartBusy.current ||
      occupancyPrompt !== null ||
      openChoice !== null ||
      occupancyChecks.current.size > 0 ||
      sceneGroupsOpen
    ) {
      setNotice("请先完成或取消当前确认，再开始组操作");
      return;
    }
    if (!registryRef.current.live) {
      onPreviewAction(action === "start" ? "启动整组" : "停止整组");
      return;
    }
    const group = uiPreferences.preferences.groups?.find((item) => item.id === groupId);
    if (!group) {
      setNotice("此场景分组已不存在");
      return;
    }
    for (const sessionId of group.sessionIds) {
      retry.cancel(sessionId, "手动场景操作使本轮自动重试失效");
    }
    sceneActive.current = true;
    sceneCancelled.current = false;
    setDrawerOpen(false);
    void sceneRun
      .start(
        { groupId: group.id, groupName: group.name, sessionIds: [...group.sessionIds] },
        action,
        {
          waitForReady: uiPreferences.preferences.sceneRunReadiness?.enabled ?? false,
          timeoutSeconds: uiPreferences.preferences.sceneRunReadiness?.timeoutSeconds ?? 120,
        },
      )
      .finally(() => {
        sceneActive.current = false;
      });
  };

  const saveSceneGroups = async (next: SceneGroup[], readiness?: SceneRunReadinessPreference) => {
    setSceneGroupsSaving(true);
    setSceneGroupsError(null);
    try {
      const result = await uiPreferences.saveGroups(next, readiness);
      if (result.ok) setNotice("场景分组已保存");
      else setSceneGroupsError(result.message ?? "无法保存场景分组");
      return result;
    } finally {
      setSceneGroupsSaving(false);
    }
  };

  const activate = (sessionId: string) => {
    void registry.activate(sessionId).then((outcome) => {
      if (outcome === null) {
        manualStartBusy.current = false;
        return;
      }
      // The Hub found something outside itself it will not decide about (#67):
      // nothing was started and nothing was associated, so there is no notice
      // to show — there is a question to ask.
      if (outcome.choice !== undefined) {
        setOpenChoice({
          sessionId,
          sessionName: configNameOf(sessionId),
          choice: outcome.choice,
        });
        return;
      }
      manualStartBusy.current = false;
      recordSuccessfulLaunch(sessionId);
      const notice = outcome?.window?.notice;
      if (notice) setNotice(notice);
    });
  };

  /**
   * Start, after saying who already holds the configured port (#99).
   *
   * The check is a read. It runs only when this click would start a stopped,
   * exited, or error session that has a port. Cancel never reaches `activate`.
   * A session with no port, one that is already running, and the preview path
   * stay on the path they had before.
   */
  const requestStart = (sessionId: string, previewLabel: string) => {
    retry.cancel(sessionId, "用户开始了新的手动启动轮次");
    if (
      sceneActive.current ||
      manualStartBusy.current ||
      occupancyPrompt !== null ||
      openChoice !== null
    ) {
      setNotice("请先完成当前启动确认或组操作");
      return;
    }
    const session = sessions.find((item) => item.config.id === sessionId);
    const step = beforeOccupancyCheck({
      live: registry.live,
      port: session?.config.port,
      status: session?.runtime.status ?? "stopped",
    });
    if (step.kind === "preview") {
      onPreviewAction(previewLabel);
      return;
    }
    if (step.kind === "activate") {
      manualStartBusy.current = true;
      activate(sessionId);
      return;
    }
    const port = session?.config.port;
    if (typeof port !== "number" || occupancyChecks.current.has(sessionId)) return;
    manualStartBusy.current = true;
    occupancyChecks.current.add(sessionId);
    const sessionName = configNameOf(sessionId);
    const showUnreadable = () => {
      setOccupancyPrompt({ sessionId, sessionName, port, mode: "unreadable", rows: [] });
    };
    void invoke<unknown>(PORT_OCCUPANCY_COMMAND, { sessionId })
      .then((raw) => {
        if (!isPortOccupancyDto(raw)) {
          showUnreadable();
          return;
        }
        const follow = afterOccupancyCheck(raw);
        if (follow.kind === "activate") {
          activate(sessionId);
          return;
        }
        setOccupancyPrompt({
          sessionId,
          sessionName,
          port: raw.port ?? port,
          mode: follow.mode,
          rows: follow.mode === "occupied" ? follow.rows : [],
        });
      })
      .catch(showUnreadable)
      .finally(() => {
        occupancyChecks.current.delete(sessionId);
      });
  };

  const cancelOccupancy = () => {
    if (occupancyAnswer.current !== null) {
      cancelScene();
      return;
    }
    manualStartBusy.current = false;
    if (afterPromptChoice("cancel") === "stay") setOccupancyPrompt(null);
  };

  const continueOccupancy = () => {
    if (occupancyPrompt === null) return;
    const sessionId = occupancyPrompt.sessionId;
    setOccupancyPrompt(null);
    if (occupancyAnswer.current !== null) {
      const answer = occupancyAnswer.current;
      occupancyAnswer.current = null;
      answer(true);
      return;
    }
    if (afterPromptChoice("continue") === "activate") activate(sessionId);
  };

  const cancelOpen = () => {
    if (openAnswer.current !== null) {
      cancelScene();
      return;
    }
    manualStartBusy.current = false;
    setOpenChoice(null);
  };

  /**
   * Answer the question (#67).
   *
   * Three answers carry three different truths, and the user is owed the one
   * that happened: an association that found a window behind it says so, an
   * association that could not bring it forward says *that* (the window step's
   * own notice), and starting a new copy says what it left alone.
   */
  const resolveOpen = (resolution: OpenResolutionDto) => {
    if (openChoice === null) return;
    const { sessionId } = openChoice;
    setOpenChoice(null);
    if (openAnswer.current !== null) {
      const answer = openAnswer.current;
      openAnswer.current = null;
      answer(resolution);
      return;
    }
    void registry.resolveOpen(sessionId, resolution).then((outcome) => {
      manualStartBusy.current = false;
      if (outcome === null) return;
      recordSuccessfulLaunch(sessionId);
      const fallback =
        resolution.kind === "new"
          ? "已由 Hub 启动它自己的一份；此前运行的那份没有被结束"
          : "已关联正在运行的实例，Hub 没有另启一份";
      setNotice(outcome.window?.notice ?? fallback);
    });
  };

  const onSessionAction = (action: SessionAction, target: SessionView | undefined = selected) => {
    if (target === undefined) return;
    const selected = target;
    const label = SESSION_ACTION_LABELS[action];
    if (action === "copy-path") {
      if (selected.config.cwd === undefined) {
        setNotice("该会话未配置工作目录，没有可复制的路径");
        return;
      }
      copyPathToClipboard(selected.config.cwd, setNotice);
      return;
    }
    if (!registry.live) {
      onPreviewAction(label);
      return;
    }
    if (
      action === "stop" ||
      action === "restart" ||
      action === "force-stop" ||
      action === "remove-application" ||
      action === "remove-session"
    ) {
      retry.cancel(selected.config.id, "用户手动控制会话，本轮自动重试已取消");
    }
    switch (action) {
      // Opening, not starting (#64): the activation semantics are what keep a
      // second click from creating a second run of the same application.
      case "start":
        requestStart(selected.config.id, label);
        break;
      case "stop":
        registry.stop(selected.config.id);
        break;
      case "restart":
        registry.restart(selected.config.id);
        break;
      case "force-stop":
        registry.forceStop(selected.config.id);
        break;
      case "open-url":
        registry.openUrl(selected.config.id);
        break;
      case "open-directory":
        registry.openDirectory(selected.config.id);
        break;
      case "save-config":
        onOpenSaveTerminal();
        break;
      case "edit-application":
        onOpenEditApplication(selected.config.id);
        break;
      case "remove-application":
        setRemoveApplicationTarget(selected.config);
        break;
      case "remove-session":
        void registry.closeTerminal(selected.config.id);
        break;
      default:
        setNotice(`「${label}」尚未接入`);
    }
  };

  const runPaletteAction = (sessionId: string, action: SessionAction) => {
    const current = registryRef.current;
    const target = current.sessions.find((session) => session.config.id === sessionId);
    if (target === undefined) {
      setNotice("此应用已不存在，请重新选择");
      return;
    }
    const command = paletteCommands([target], {
      selectedSessionId: selectedId,
      live: current.live,
      pendingSessionIds: new Set(current.pendingLifecycleActions.keys()),
      closingSessionIds: current.closingSessionIds,
    }).find((item) => item.action === action);
    if (command === undefined || command.disabledReason !== null) {
      setNotice(command?.disabledReason ?? "此操作当前不可用");
      return;
    }
    onSessionAction(action, target);
  };

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const openPalette = (event: KeyboardEvent) => {
      const terminalFocused = Boolean(
        (event.target as Element | null)?.closest?.(".xterm") ||
        document.activeElement?.closest(".xterm"),
      );
      const modalOpen = Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
      if (!opensCommandPalette(event, terminalFocused, modalOpen)) return;
      event.preventDefault();
      event.stopPropagation();
      setCommandPaletteOpen(true);
    };
    window.addEventListener("keydown", openPalette, true);
    return () => window.removeEventListener("keydown", openPalette, true);
  }, []);

  /** The form, in whichever branch of the shell is on screen. */
  const addApplicationDialog = addApplicationOpen ? (
    <AddApplicationDialog
      onSubmit={onAddApplication}
      onRecommendDisplay={recommendDisplay}
      onPickPath={discovery.pick}
      onScanDirectory={discovery.scan}
      onClose={() => setAddApplicationOpen(false)}
    />
  ) : null;

  /**
   * The same form, opened on the application being edited.
   *
   * Keyed by the target: a different entry is a different form, and mounting
   * it fresh is what keeps one entry's values out of another's inputs.
   */
  const editApplicationDialog =
    editApplicationTarget === null ? null : (
      <AddApplicationDialog
        key={editApplicationTarget.id}
        initial={editApplicationTarget}
        onSubmit={onUpdateApplication}
        onRecommendDisplay={recommendDisplay}
        onPickPath={discovery.pick}
        onScanDirectory={discovery.scan}
        onClose={() => setEditApplicationTarget(null)}
      />
    );

  /**
   * The save form (#65), holding the terminal it was opened for.
   *
   * The target is captured here rather than read from the selection when the
   * form is submitted: the workspace can move under an open dialog, and saving
   * whichever session happened to be selected at that moment would save a
   * terminal the user never asked about.
   */
  const openChoiceDialog =
    openChoice === null ? null : (
      <OpenChoiceDialog
        sessionName={openChoice.sessionName}
        choice={openChoice.choice}
        onResolve={resolveOpen}
        onClose={cancelOpen}
      />
    );

  const occupancyDialog =
    occupancyPrompt === null ? null : (
      <PortOccupancyDialog
        key={occupancyPrompt.sessionId}
        sessionName={occupancyPrompt.sessionName}
        port={occupancyPrompt.port}
        mode={occupancyPrompt.mode}
        lines={describeOccupants(
          occupancyPrompt.rows,
          sessions.map((session) => ({ id: session.config.id, name: session.config.name })),
          occupancyPrompt.sessionId,
        )}
        onContinue={continueOccupancy}
        onClose={cancelOccupancy}
      />
    );

  const saveTerminalDialog =
    saveTerminalTarget === null ? null : (
      <SaveTerminalDialog
        config={saveTerminalTarget}
        onSubmit={async (form: SaveTerminalFormDto) => {
          const wasRunning =
            registryRef.current.sessions.find((item) => item.config.id === saveTerminalTarget.id)
              ?.runtime.status === "running";
          const result = await registry.saveTerminal(saveTerminalTarget.id, form);
          if (result.ok) {
            const remainsRunning =
              registryRef.current.sessions.find((item) => item.config.id === saveTerminalTarget.id)
                ?.runtime.status === "running";
            if (wasRunning || remainsRunning) recordSuccessfulLaunch(saveTerminalTarget.id, true);
            setSaveTerminalTarget(null);
            const target: HighlightRulesTarget = {
              scope: "session",
              sessionId: saveTerminalTarget.id,
              name: form.name,
              temporary: false,
            };
            if (uiPreferences.temporarySessions[saveTerminalTarget.id] !== undefined) {
              const rulesResult = await uiPreferences.save(target, uiPreferences.draftFor(target));
              setNotice(
                rulesResult.ok
                  ? `已保存「${form.name}」及高亮规则，下次打开 Hub 仍然可用`
                  : `已保存「${form.name}」的启动配置；高亮规则仍仅本次有效：${rulesResult.message}`,
              );
            } else {
              setNotice(`已保存「${form.name}」，下次打开 Hub 仍然可用`);
            }
          }
          return result;
        }}
        onClose={() => setSaveTerminalTarget(null)}
      />
    );

  const removeApplicationDialog =
    removeApplicationTarget === null ? null : (
      <RemoveApplicationDialog
        key={removeApplicationTarget.id}
        config={removeApplicationTarget}
        onSubmit={async () => {
          const result = await registry.removeApplication(removeApplicationTarget.id);
          if (result.ok) {
            setRemoveApplicationTarget(null);
            setNotice(`已从受管名单移除「${removeApplicationTarget.name}」`);
          }
          return result;
        }}
        onClose={() => setRemoveApplicationTarget(null)}
      />
    );

  return (
    <div className="app-shell">
      <TitleBar
        summary={titlebarSummaryText(counts)}
        pill={connection.state === "unavailable" ? "preview" : "connected"}
        narrow={narrow}
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((open) => !open)}
        onOpenUpdates={() => setUpdatesOpen(true)}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onOpenHighlightRules={() => setHighlightRulesTarget({ scope: "global" })}
        onOpenConfig={registry.live ? () => setConfigMaintenanceOpen(true) : undefined}
        onOpenRestoreLaunch={registry.live ? openRestoreLaunch : undefined}
        onNotice={setNotice}
      />
      <div className={`app-main${narrow ? " app-main--narrow" : ""}`}>
        {narrow && drawerOpen && (
          <div
            className="app-main__backdrop"
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
        )}
        <div className={`app-main__rail${narrow && drawerOpen ? " app-main__rail--open" : ""}`}>
          <Sidebar
            groups={groups}
            selectedId={selected?.config.id ?? ""}
            now={now}
            summary={sidebarSummaryText(counts)}
            query={query}
            onQueryChange={setQuery}
            onSelect={(sessionId) => selectSession(sessionId)}
            onAdd={onCreateTerminal}
            onAddApplication={onOpenAddApplication}
            sessionOrder={layoutDraft.sessionOrder}
            onSessionOrderChange={(sessionOrder) => persistLayoutPatch({ sessionOrder })}
            collapsedGroupIds={layoutDraft.collapsedGroupIds}
            onCollapsedGroupIdsChange={(collapsedGroupIds) =>
              persistLayoutPatch({ collapsedGroupIds })
            }
            onManageGroups={() => {
              if (!registry.live) {
                onPreviewAction("场景分组");
                return;
              }
              if (
                sceneActive.current ||
                manualStartBusy.current ||
                occupancyPrompt !== null ||
                openChoice !== null
              ) {
                setNotice("请先完成当前确认或组操作");
                return;
              }
              if (
                !uiPreferences.loaded ||
                uiPreferences.loading ||
                uiPreferences.readError !== null
              ) {
                setNotice(uiPreferences.readError ?? "正在读取已保存的场景分组，请稍后重试");
                return;
              }
              setSceneGroupsError(null);
              setSceneGroupsOpen(true);
              setDrawerOpen(false);
            }}
            onGroupAction={onGroupAction}
            groupBusy={sceneRun.run?.running ?? false}
            view={railView}
            onViewChange={setRailView}
            portSummary={ports.summary}
            portQuery={ports.query}
            onPortQueryChange={ports.setQuery}
            portGroups={ports.groups}
            selectedPortKey={ports.selected?.key ?? ""}
            onSelectPort={ports.select}
            portEmpty={ports.empty}
          />
        </div>
        <section className="workspace">
          <div
            className={`workspace__session${selected === undefined ? " workspace__session--empty" : ""}`}
            hidden={railView === "ports"}
          >
            {selected === undefined ? (
              <>
                {registry.loading && (
                  <div
                    className={`workspace__registry-status${registry.initializationError ? " workspace__registry-status--error" : ""}`}
                    role={registry.initializationError ? "alert" : "status"}
                    aria-label="会话同步状态"
                  >
                    <div className="workspace__registry-status-heading">
                      <span
                        className={`pip ${registry.initializationError ? "pip--err" : "pip--warn"}`}
                        aria-hidden="true"
                      />
                      <strong>
                        {registry.initializationError ? "暂时无法读取会话状态" : "正在同步会话…"}
                      </strong>
                    </div>
                    <p>
                      {registry.initializationError
                        ? `${registry.initializationError} · 正在自动重试。`
                        : "正在连接到后台并读取已配置会话。"}
                    </p>
                  </div>
                )}
                <ConfigDiagnostics
                  report={registry.configReport}
                  error={registry.configReportError}
                  sessionCount={diagnosticSessionCount}
                  reloading={configMaintenance.busy}
                  relocating={relocationBusy}
                  onRelocate={registry.live ? (item) => void beginRelocation(item) : undefined}
                  onReload={
                    registry.live
                      ? () => {
                          setConfigMaintenanceOpen(true);
                          void configMaintenance.controller.reload();
                        }
                      : undefined
                  }
                />
                {!registry.loading && (
                  <div className="workspace__empty-hint">
                    <p className="workspace__empty-title">还没有会话</p>
                    <p>
                      {narrow
                        ? "请打开左上角会话列表，点击“添加应用”保存常用应用，或点击“新建 PowerShell”直接打开终端。"
                        : "首次使用，请点击左下方“添加应用”保存常用应用，或点击“新建 PowerShell”直接打开终端。"}
                    </p>
                    <p>添加的应用下次打开仍在；临时终端只在主动保存启动配置后保留。</p>
                  </div>
                )}
              </>
            ) : (
              <>
                <SessionHeader
                  config={selected.config}
                  runtime={selected.runtime}
                  busy={selected.busy ?? false}
                  ready={isReady(selected.runtime)}
                  now={now}
                  onAction={onSessionAction}
                  closing={registry.closingSessionIds.has(selected.config.id)}
                  pendingAction={registry.pendingLifecycleActions.get(selected.config.id) ?? null}
                  onOpenHighlightRules={() =>
                    setHighlightRulesTarget({
                      scope: "session",
                      sessionId: selected.config.id,
                      name: selected.config.name,
                      temporary: selected.config.temporary === true,
                    })
                  }
                />
                {showExitTermination && exitRunKey !== null && !exitNoticeDismissed && (
                  <SessionExitNotice
                    name={selected.config.name}
                    exitCode={selected.runtime.exitCode ?? selectedRetry?.exitCode ?? null}
                    reason={selectedTermination.reason}
                    recentOutput={selectedTermination.recentOutput}
                    attempts={selectedRetry?.attempt ?? 0}
                    maxAttempts={
                      selectedRetry?.maxAttempts ?? selectedRetryPolicy?.maxAttempts ?? 0
                    }
                    state={exitNoticeState}
                    detail={exitNoticeDetail}
                    busy={registry.pendingLifecycleActions.has(selected.config.id)}
                    onRestart={() =>
                      requestStart(selected.config.id, `重新启动 ${selected.config.name}`)
                    }
                    onCancel={() => retry.cancel(selected.config.id, "已取消本轮自动重试")}
                    onDismiss={() => {
                      if (exitRunKey !== null) {
                        setDismissedRetryRuns((previous) => new Set(previous).add(exitRunKey));
                        retry.clear(selected.config.id);
                      }
                    }}
                  />
                )}
                <ConfigDiagnostics
                  report={registry.configReport}
                  error={registry.configReportError}
                  sessionCount={diagnosticSessionCount}
                  reloading={configMaintenance.busy}
                  relocating={relocationBusy}
                  onRelocate={registry.live ? (item) => void beginRelocation(item) : undefined}
                  onReload={
                    registry.live
                      ? () => {
                          setConfigMaintenanceOpen(true);
                          void configMaintenance.controller.reload();
                        }
                      : undefined
                  }
                />
                {registry.live && selected.runtime.status === "running" && (
                  <SessionResources key={selected.config.id} sessionId={selected.config.id} />
                )}
                <WorkspaceTabs active={tab} onChange={setTab} />
                <div className="workspace__content">
                  {tab === "terminal" &&
                    // A standalone-window application has no Hub-side stream to
                    // render (#66): the pane says where its console is instead of
                    // drawing an empty terminal for a console the Hub does not own.
                    (isStandalone(selected.config) ? (
                      <StandalonePanel
                        session={selected}
                        onActivate={() =>
                          requestStart(selected.config.id, `打开 ${selected.config.name}`)
                        }
                      />
                    ) : (
                      <TerminalHost
                        session={selected}
                        live={registry.live}
                        focusRequest={focusRequest}
                        highlightRules={highlightRules}
                        onStart={() =>
                          requestStart(selected.config.id, `启动 ${selected.config.name}`)
                        }
                      />
                    ))}
                  {/* Keyed by session so the Logs tab's own state — the pending
                retention question above all — belongs to one session. */}
                  {tab === "logs" && (
                    <LogsPanel
                      key={selected.config.id}
                      session={selected}
                      onNotice={setNotice}
                      active={railView === "sessions"}
                      highlightRules={highlightRules}
                    />
                  )}
                  {tab === "details" && (
                    <DetailsPanel
                      session={selected}
                      sessions={sessions}
                      onSaveTerminal={onOpenSaveTerminal}
                      onNotice={setNotice}
                      appVersion={connection.state === "connected" ? connection.version : null}
                      closing={registry.closingSessionIds.has(selected.config.id)}
                    />
                  )}
                </div>
              </>
            )}
          </div>
          {railView === "ports" && (
            <PortsWorkspace
              connected={connection.state === "connected"}
              rows={ports.filtered}
              selected={ports.selected}
              caption={ports.caption}
              empty={ports.empty}
              inProgress={ports.inProgress}
              onSelect={ports.select}
              onRefresh={ports.refresh}
              onOpenSession={openPortSession}
              openableSessionId={(row) =>
                openableSessionId(
                  row,
                  sessions.map((session) => ({ id: session.config.id, name: session.config.name })),
                )
              }
            />
          )}
          {sceneRun.run !== null && (
            <SceneRunPanel run={sceneRun.run} onCancel={cancelScene} onClose={sceneRun.clear} />
          )}
        </section>
      </div>
      <StatusBar counts={counts} connection={connection} notice={statusNotice} />
      <CommandPalette
        open={commandPaletteOpen}
        sessions={sessions}
        selectedSessionId={selected?.config.id ?? ""}
        live={registry.live}
        pendingSessionIds={new Set(registry.pendingLifecycleActions.keys())}
        closingSessionIds={registry.closingSessionIds}
        actions={{
          start: (id) => runPaletteAction(id, "start"),
          stop: (id) => runPaletteAction(id, "stop"),
          restart: (id) => runPaletteAction(id, "restart"),
          openUrl: (id) => runPaletteAction(id, "open-url"),
          openDirectory: (id) => runPaletteAction(id, "open-directory"),
        }}
        onSelectSession={selectSession}
        onClose={() => setCommandPaletteOpen(false)}
      />
      {addApplicationDialog}
      {editApplicationDialog}
      {saveTerminalDialog}
      {removeApplicationDialog}
      {openChoiceDialog}
      {occupancyDialog}
      {restoreLaunchOpen && (
        <RestoreLaunchDialog
          candidates={restoreCandidates}
          initialSelectedIds={restoreLaunchIds ?? []}
          onConfirm={confirmRestoreLaunch}
          onClose={() => setRestoreLaunchOpen(false)}
        />
      )}
      {sceneGroupsOpen && (
        <SceneGroupsDialog
          groups={uiPreferences.preferences.groups ?? []}
          readiness={
            uiPreferences.preferences.sceneRunReadiness ?? { enabled: false, timeoutSeconds: 120 }
          }
          sessions={sessions.filter((session) => !session.config.temporary)}
          saving={sceneGroupsSaving || uiPreferences.saving > 0}
          error={sceneGroupsError}
          onSave={saveSceneGroups}
          onClose={() => setSceneGroupsOpen(false)}
        />
      )}
      {relocationPreview !== null && (
        <RelocateApplicationDialog
          key={`${relocationPreview.index}-${relocationPreview.sessionId}`}
          preview={relocationPreview}
          onPickDirectory={(cwd) => discovery.pick("directory", cwd)}
          onSubmit={async (form) => {
            setRelocationBusy(true);
            try {
              const result = await invoke<unknown>("relocate_config_entry", { form });
              if (!isConfigMaintenanceResult(result))
                throw new Error("修复回复格式无效，请重新加载确认保存结果。");
              registry.adoptConfigReport(result.report);
              setRelocationPreview(null);
              setNotice(
                result.changes.map((change) => change.message).join("；") ||
                  "目录配置已保存并重新加载",
              );
            } finally {
              setRelocationBusy(false);
            }
          }}
          onClose={() => setRelocationPreview(null)}
        />
      )}
      {configMaintenanceOpen && (
        <ConfigMaintenanceDialog
          maintenance={configMaintenance}
          onClose={() => setConfigMaintenanceOpen(false)}
        />
      )}
      {highlightRulesTarget !== null && (
        <HighlightRulesDialog
          key={highlightRulesTarget.scope === "global" ? "global" : highlightRulesTarget.sessionId}
          target={highlightRulesTarget}
          initial={
            uiPreferences.loaded ||
            (highlightRulesTarget.scope === "session" && highlightRulesTarget.temporary)
              ? uiPreferences.draftFor(highlightRulesTarget)
              : null
          }
          globalRules={uiPreferences.preferences.rules}
          loading={uiPreferences.loading}
          readError={uiPreferences.readError}
          onReload={() => {
            void uiPreferences.reload();
          }}
          onSave={async (target, draft) => {
            const outcome = await uiPreferences.save(target, draft);
            if (outcome.ok)
              setNotice(
                outcome.persistence === "memory"
                  ? "高亮规则已应用 · 仅本次会话有效，未写入磁盘"
                  : "高亮规则已保存",
              );
            return outcome;
          }}
          onClose={() => setHighlightRulesTarget(null)}
        />
      )}
      {updatesOpen && (
        <AppUpdateDialog
          currentVersion={connection.state === "connected" ? connection.version : null}
          connected={connection.state === "connected"}
          update={appUpdate}
          onClose={() => setUpdatesOpen(false)}
        />
      )}
    </div>
  );
}
