import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionGroup } from "../../state/derivations";
import type { ListedPort, PortGroup } from "../../state/ports";
import type { SessionView } from "../../state/session-view";
import Sidebar, {
  filterAndSortSessionGroups,
  initialCollapsedPortGroups,
  moveSessionOrder,
  portGroupCollapseId,
  sessionGroupAfterTitleToggle,
  sessionGroupExpanded,
  sessionGroupToggleName,
  type SidebarProps,
} from "./Sidebar";

function render(overrides: Partial<SidebarProps> = {}): string {
  return renderToStaticMarkup(
    createElement(Sidebar, {
      groups: [],
      selectedId: "",
      now: new Date(0),
      summary: "0 运行 · 0 会话",
      query: "",
      onQueryChange: vi.fn(),
      onSelect: vi.fn(),
      onAdd: vi.fn(),
      onAddApplication: vi.fn(),
      ...overrides,
    }),
  );
}

function session(id: string, name: string, group: string): SessionView {
  return {
    group,
    config: {
      id,
      name,
      sessionType: "terminal",
      display: "internal",
      lifecycle: "managed",
      logging: { mode: "off", source: "none" },
    },
    runtime: {
      sessionId: id,
      status: "stopped",
      ptyAttached: false,
      external: false,
      logging: { mode: "off", source: "none" },
      buffer: { bytes: 0, lines: 0, droppedBytes: 0 },
      health: null,
    },
    runs: [],
  };
}

function group(id: string, label: string, hint: string, names: readonly string[]): SessionGroup {
  return {
    group: { id, label, hint },
    items: names.map((name) => session(name.toLowerCase(), name, id)),
  };
}

/** Rows the rail keeps once the collapse rules have been applied. */
function visibleNames(
  collapsed: ReadonlySet<string>,
  groupId: string,
  query: string,
  names: readonly string[],
): readonly string[] {
  return sessionGroupExpanded(collapsed, groupId, query, names.length) ? names : [];
}

function listener(
  port: number,
  processName: string,
  attribution: ListedPort["attribution"] = "external",
): ListedPort {
  return {
    key: `${attribution}:${port}`,
    protocol: "TCP",
    address: "127.0.0.1",
    port,
    pid: port,
    processName,
    programPath: null,
    attribution,
    sessionId: attribution === "session" ? "comfy" : null,
    sessionName: attribution === "session" ? "ComfyUI" : null,
  };
}

function portGroup(
  id: PortGroup["id"],
  title: string,
  hint: string,
  rows: readonly ListedPort[],
): PortGroup {
  return { id, title, hint, rows: [...rows] };
}

/** Port rows still on screen once that group's collapse rule has been applied. */
function visiblePorts(
  collapsed: ReadonlySet<string>,
  groupId: string,
  query: string,
  rows: readonly ListedPort[],
): readonly ListedPort[] {
  return sessionGroupExpanded(collapsed, portGroupCollapseId(groupId), query, rows.length)
    ? rows
    : [];
}

describe("Sidebar", () => {
  it("offers scene management and actions only for custom session groups", () => {
    const custom = { ...group("scene:work", "工作", "", ["App"]), sceneId: "work" };
    const markup = render({
      groups: [custom, group("configured", "Configured", "config.yaml", ["Other"])],
      onManageGroups: vi.fn(),
      onGroupAction: vi.fn(),
      groupBusy: true,
    });
    expect(markup).toContain("场景分组");
    expect(markup).toMatch(/aria-label="启动整组 工作"[^>]*disabled/);
    expect(markup).toMatch(/aria-label="停止整组 工作"[^>]*disabled/);
    expect(markup).not.toContain("启动整组 Configured");
    expect(render({ view: "ports", onManageGroups: vi.fn() })).not.toContain("场景分组");
  });

  /**
   * Spec #59 decision 7: the quick entry and the form entry are two controls
   * with two labels. The reference's mixed wording ("新建 PowerShell / 服务")
   * is what that decision cancels — a label that mentions both is how the two
   * became confused in the first place.
   */
  it("keeps the quick entry and the application form apart", () => {
    const markup = render();

    expect(markup).toContain("新建 PowerShell");
    expect(markup).toContain("添加应用");
    expect(markup).not.toContain("新建 PowerShell / 服务");
  });

  it("places the two footer actions on one row and keeps them off the ports view", () => {
    const sessions = render();
    const row = sessions.match(/<div class="sidebar__actions">([\s\S]*?)<\/div>/);

    expect(row).not.toBeNull();
    expect(row?.[1]).toContain("新建 PowerShell");
    expect(row?.[1]).toContain("添加应用");
    expect(row?.[1]?.match(/<button/g)).toHaveLength(2);

    const ports = render({ view: "ports" });
    expect(ports).toContain("只查看占用，不结束进程。");
    expect(ports).not.toContain("sidebar__actions");
    expect(ports).not.toContain("新建 PowerShell");
    expect(ports).not.toContain("添加应用");
  });

  it("names an expanded session group and still shows its rows, title, and hint", () => {
    const markup = render({
      groups: [
        group("configured", "Configured", "config.yaml", ["ComfyUI"]),
        group("temporary", "Temporary", "用完即走的终端", ["Scratch"]),
      ],
      selectedId: "comfyui",
    });

    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('aria-label="Configured，已展开"');
    expect(markup).toContain('aria-label="Temporary，已展开"');
    expect(markup).toContain("ComfyUI");
    expect(markup).toContain("Scratch");
    expect(markup).toContain("config.yaml");
    expect(markup).toContain("用完即走的终端");
    expect(markup).toContain('aria-current="true"');
    expect(markup).toContain("新建 PowerShell");
    expect(markup).toContain("添加应用");
  });

  it("starts external folded and leaves managed and unavailable open", () => {
    const markup = render({
      view: "ports",
      portGroups: [
        portGroup("managed", "受管", "对上了会话", [listener(8188, "comfy.exe", "session")]),
        portGroup("external", "外部", "Hub 以外", [listener(54321, "nginx.exe")]),
        portGroup("unavailable", "信息不可用", "不猜测归属", [
          listener(7777, "mystery.exe", "unavailable"),
        ]),
      ],
    });

    expect(markup).toContain('aria-label="受管，已展开"');
    expect(markup).toContain('aria-label="外部，已折叠"');
    expect(markup).toContain('aria-label="信息不可用，已展开"');
    expect(markup).toContain("sidebar__group-toggle");
    expect(markup).toContain("sidebar__group-chevron");
    expect(markup).toContain("comfy.exe");
    expect(markup).toContain("mystery.exe");
    expect(markup).toContain("对上了会话");
    expect(markup).toContain("Hub 以外");
    expect(markup).toContain("不猜测归属");
    expect(markup).not.toContain("nginx.exe");
    expect(markup).not.toContain(">54321<");
    expect(markup).toContain("只查看占用，不结束进程。");
    expect(markup).not.toContain("结束占用");
  });

  it("shows external rows when the query matches inside that group", () => {
    const markup = render({
      view: "ports",
      portQuery: "nginx",
      portGroups: [portGroup("external", "外部", "Hub 以外", [listener(54321, "nginx.exe")])],
    });

    expect(markup).toContain('aria-label="外部，已展开"');
    expect(markup).toContain("nginx.exe");
    expect(markup).toContain(">54321<");
    expect(markup).toContain("Hub 以外");
  });

  it("keeps the empty port state when nothing matches", () => {
    const markup = render({
      view: "ports",
      portQuery: "no-such-port",
      portGroups: [],
      portEmpty: "没有匹配的端口。",
    });

    expect(markup).toContain("没有匹配的端口。");
    expect(markup).not.toContain("session-row");
    expect(markup).not.toContain("nginx.exe");
  });

  it("uses controlled IDs for configured, temporary, scene, and port group collapse", () => {
    const collapsedGroupIds = [
      "configured",
      "temporary",
      "scene:work",
      "port:managed",
      "port:external",
      "port:unavailable",
    ];
    const markup = render({
      groups: [
        group("configured", "Configured", "", ["Saved"]),
        group("temporary", "Temporary", "", ["Scratch"]),
        { ...group("scene:work", "工作", "", ["Scene app"]), sceneId: "work" },
      ],
      collapsedGroupIds,
    });
    const portMarkup = render({
      view: "ports",
      portGroups: [
        portGroup("managed", "受管", "", [listener(8188, "managed.exe", "session")]),
        portGroup("external", "外部", "", [listener(54321, "external.exe")]),
        portGroup("unavailable", "信息不可用", "", [listener(7777, "unknown.exe", "unavailable")]),
      ],
      collapsedGroupIds,
    });

    expect(markup).toContain('aria-label="Configured，已折叠"');
    expect(markup).toContain('aria-label="Temporary，已折叠"');
    expect(markup).toContain('aria-label="工作，已折叠"');
    expect(portMarkup).toContain('aria-label="受管，已折叠"');
    expect(portMarkup).toContain('aria-label="外部，已折叠"');
    expect(portMarkup).toContain('aria-label="信息不可用，已折叠"');
  });

  it("temporarily opens matching collapsed groups without reporting a saved change", () => {
    const onCollapsedGroupIdsChange = vi.fn();
    const collapsedGroupIds = ["configured"];
    const matching = render({
      groups: [group("configured", "Configured", "", ["ComfyUI"])],
      query: "comfy",
      collapsedGroupIds,
      onCollapsedGroupIdsChange,
    });
    const cleared = render({
      groups: [group("configured", "Configured", "", ["ComfyUI"])],
      query: "",
      collapsedGroupIds,
      onCollapsedGroupIdsChange,
    });

    expect(matching).toContain('aria-label="Configured，已展开"');
    expect(cleared).toContain('aria-label="Configured，已折叠"');
    expect(onCollapsedGroupIdsChange).not.toHaveBeenCalled();
    expect(collapsedGroupIds).toEqual(["configured"]);
  });

  it("preserves the configured order by default and keeps scene/temporary groups intact", () => {
    const markup = render({
      groups: [
        group("configured", "Configured", "", ["Alpha", "Beta"]),
        { ...group("scene:work", "工作", "", ["Scene A", "Scene B"]), sceneId: "work" },
        group("temporary", "Temporary", "", ["Scratch"]),
      ],
      sessionOrder: ["beta", "alpha", "scene a", "scene b", "scratch"],
    });
    const rowNames = [...markup.matchAll(/class="session-row__name">([^<]+)</g)].map(
      (match) => match[1],
    );

    expect(rowNames).toEqual(["Beta", "Alpha", "Scene A", "Scene B", "Scratch"]);
    expect(markup).toContain('aria-label="上移会话 Alpha"');
    expect(markup).toContain('aria-label="下移会话 Beta"');
  });

  it("intersects search and status results without changing a scene target", () => {
    const scene = {
      ...group("scene:work", "工作", "", ["Matching API", "Matching Local", "Other API"]),
      sceneId: "work",
    };
    const searchResults = {
      ...scene,
      items: scene.items
        .map((item) =>
          item.config.name !== "Matching Local"
            ? { ...item, runtime: { ...item.runtime, status: "running" as const } }
            : item,
        )
        .filter((item) => item.config.name.toLowerCase().includes("matching")),
    };
    const runningResults = filterAndSortSessionGroups([searchResults], "running", "name", []);
    const matchingCount = runningResults.reduce((count, entry) => count + entry.items.length, 0);

    expect(matchingCount).toBe(1);
    expect(runningResults[0]?.items.map((item) => item.config.name)).toEqual(["Matching API"]);
    expect(runningResults[0]?.sceneId).toBe("work");
  });

  it("keeps the current-view notice when filtering hides the selected session", () => {
    const markup = render({
      groups: [group("configured", "Configured", "", ["Visible app"])],
      selectedId: "hidden-app",
      query: "visible",
    });

    expect(markup).toContain("匹配 1 项");
    expect(markup).toContain("当前查看对象：会话 hidden-app（已被侧栏筛选隐藏）");
    expect(markup).not.toContain('class="session-row--selected"');
  });

  it("keeps filtered rows stable and supports explicit name sorting", () => {
    const onSessionOrderChange = vi.fn();
    const markup = render({
      groups: [group("configured", "Configured", "", ["Beta", "Gamma"])],
      query: "matching",
      sessionOrder: [],
      onSessionOrderChange,
    });

    expect(markup).toContain("Beta");
    expect(markup).toContain("Gamma");
    expect(markup).not.toContain('aria-label="上移会话');
    expect(markup).not.toContain('aria-label="下移会话');
    expect(onSessionOrderChange).not.toHaveBeenCalled();

    const byName = filterAndSortSessionGroups(
      [group("configured", "Configured", "", ["Gamma", "Beta", "Alpha"])],
      "all",
      "name",
      ["gamma", "alpha", "beta"],
    );
    expect(byName[0]?.items.map((item) => item.config.name)).toEqual(["Alpha", "Beta", "Gamma"]);

    const manuallyOrdered = filterAndSortSessionGroups(
      [group("configured", "Configured", "", ["Alpha", "Beta", "Gamma"])],
      "all",
      "order",
      ["gamma", "alpha", "beta"],
    );
    expect(manuallyOrdered[0]?.items.map((item) => item.config.name)).toEqual([
      "Gamma",
      "Alpha",
      "Beta",
    ]);
  });

  it("moves ungrouped IDs while preserving the full session order and scene order", () => {
    const sessionOrder = ["alpha", "scene-a", "beta", "missing", "scene-b", "gamma"];
    const moved = moveSessionOrder(sessionOrder, ["alpha", "beta", "gamma"], "gamma", -1);
    const boundary = moveSessionOrder(sessionOrder, ["alpha", "beta", "gamma"], "alpha", -1);

    expect(moved).toEqual(["alpha", "scene-a", "gamma", "missing", "scene-b", "beta"]);
    expect(boundary).toEqual(sessionOrder);
    expect(sessionOrder).toEqual(["alpha", "scene-a", "beta", "missing", "scene-b", "gamma"]);
  });

  it("does not reorder scene membership when sessionOrder is supplied", () => {
    const markup = render({
      groups: [
        {
          ...group("scene:work", "工作", "", ["Second", "First"]),
          sceneId: "work",
        },
      ],
      sessionOrder: ["first", "second"],
    });
    const rowNames = [...markup.matchAll(/class="session-row__name">([^<]+)</g)].map(
      (match) => match[1],
    );

    expect(rowNames).toEqual(["Second", "First"]);
    expect(markup).not.toContain('aria-label="上移会话 Second"');
    expect(markup).not.toContain('aria-label="上移会话 First"');
  });
});

describe("session group collapse", () => {
  it("starts every session group expanded", () => {
    const collapsed = new Set<string>();

    expect(visibleNames(collapsed, "configured", "", ["ComfyUI", "KoboldCpp"])).toEqual([
      "ComfyUI",
      "KoboldCpp",
    ]);
    expect(visibleNames(collapsed, "temporary", "", ["Scratch"])).toEqual(["Scratch"]);
    expect(visibleNames(collapsed, "custom", "", ["Other"])).toEqual(["Other"]);
    expect(sessionGroupToggleName("Configured", true)).toBe("Configured，已展开");
  });

  it("hides a group's rows when its title is toggled, and shows them on the next toggle", () => {
    const collapsed = sessionGroupAfterTitleToggle(new Set(), "configured", "", 2);

    expect(visibleNames(collapsed, "configured", "", ["ComfyUI", "KoboldCpp"])).toEqual([]);
    expect(visibleNames(collapsed, "temporary", "", ["Scratch"])).toEqual(["Scratch"]);
    expect(sessionGroupToggleName("Configured", false)).toBe("Configured，已折叠");

    const opened = sessionGroupAfterTitleToggle(collapsed, "configured", "", 2);
    expect(visibleNames(opened, "configured", "", ["ComfyUI", "KoboldCpp"])).toEqual([
      "ComfyUI",
      "KoboldCpp",
    ]);
  });

  it("opens a collapsed group while a query matches a row, then restores that choice", () => {
    const collapsed = sessionGroupAfterTitleToggle(new Set(), "configured", "", 2);
    expect(visibleNames(collapsed, "configured", "", ["ComfyUI", "KoboldCpp"])).toEqual([]);

    expect(visibleNames(collapsed, "configured", "comfy", ["ComfyUI"])).toEqual(["ComfyUI"]);
    const foldedTemporary = sessionGroupAfterTitleToggle(new Set(), "temporary", "", 1);
    expect(sessionGroupExpanded(foldedTemporary, "temporary", "comfy", 0)).toBe(false);
    const foldedCustom = sessionGroupAfterTitleToggle(new Set(), "custom", "", 1);
    expect(visibleNames(foldedCustom, "custom", "other", ["Other"])).toEqual(["Other"]);
    expect(visibleNames(foldedCustom, "custom", "", ["Other"])).toEqual([]);
    expect([...collapsed]).toEqual(["configured"]);

    expect(visibleNames(collapsed, "configured", "", ["ComfyUI", "KoboldCpp"])).toEqual([]);
    expect(visibleNames(collapsed, "configured", "   ", ["ComfyUI", "KoboldCpp"])).toEqual([]);
  });
});

describe("port group collapse", () => {
  const managed = [listener(8188, "comfy.exe", "session")];
  const external = [listener(54321, "nginx.exe"), listener(54322, "edge.exe")];
  const unavailable = [listener(7777, "mystery.exe", "unavailable")];

  it("starts with external collapsed and the other port groups expanded", () => {
    const collapsed = initialCollapsedPortGroups();

    expect([...collapsed]).toEqual(["port:external"]);
    expect(visiblePorts(collapsed, "external", "", external)).toEqual([]);
    expect(visiblePorts(collapsed, "managed", "", managed)).toEqual(managed);
    expect(visiblePorts(collapsed, "unavailable", "", unavailable)).toEqual(unavailable);
    expect(sessionGroupToggleName("外部", false)).toBe("外部，已折叠");
    expect(sessionGroupToggleName("受管", true)).toBe("受管，已展开");
  });

  it("toggles one port group from its title and leaves the others as they were", () => {
    const opened = sessionGroupAfterTitleToggle(
      initialCollapsedPortGroups(),
      "port:external",
      "",
      2,
    );
    expect(visiblePorts(opened, "external", "", external)).toEqual(external);
    expect(visiblePorts(opened, "managed", "", managed)).toEqual(managed);
    expect(sessionGroupToggleName("外部", true)).toBe("外部，已展开");

    const shut = sessionGroupAfterTitleToggle(opened, "port:external", "", 2);
    expect(visiblePorts(shut, "external", "", external)).toEqual([]);

    const foldedManaged = sessionGroupAfterTitleToggle(
      initialCollapsedPortGroups(),
      "port:managed",
      "",
      1,
    );
    expect(visiblePorts(foldedManaged, "managed", "", managed)).toEqual([]);
    expect(visiblePorts(foldedManaged, "unavailable", "", unavailable)).toEqual(unavailable);
    expect(visiblePorts(foldedManaged, "external", "", external)).toEqual([]);
    const reopened = sessionGroupAfterTitleToggle(foldedManaged, "port:managed", "", 1);
    expect(visiblePorts(reopened, "managed", "", managed)).toEqual(managed);
  });

  it("opens external for a search hit, then restores the stored choice when the query is cleared", () => {
    const collapsed = initialCollapsedPortGroups();
    expect(visiblePorts(collapsed, "external", "nginx", [external[0]])).toEqual([external[0]]);
    expect([...collapsed]).toEqual(["port:external"]);
    expect(visiblePorts(collapsed, "external", "no-such-port", [])).toEqual([]);
    expect(visiblePorts(collapsed, "external", "", external)).toEqual([]);
    expect(visiblePorts(collapsed, "external", "   ", external)).toEqual([]);

    const opened = sessionGroupAfterTitleToggle(collapsed, "port:external", "", external.length);
    expect(opened.has("port:external")).toBe(false);
    expect(visiblePorts(opened, "external", "nginx", [external[0]])).toEqual([external[0]]);
    expect(visiblePorts(opened, "external", "", external)).toEqual(external);
  });

  it("does not let a port title toggle rewrite the session collapse set", () => {
    const sessions = new Set<string>();
    const ports = initialCollapsedPortGroups();
    const nextPorts = sessionGroupAfterTitleToggle(ports, "port:managed", "", 1);
    const nextSessions = sessionGroupAfterTitleToggle(sessions, "configured", "", 2);

    expect(ports.has("port:external")).toBe(true);
    expect(ports.has("port:managed")).toBe(false);
    expect([...nextPorts].sort()).toEqual(["port:external", "port:managed"]);
    expect([...nextSessions]).toEqual(["configured"]);
    expect(nextSessions.has("external")).toBe(false);
    expect(nextPorts.has("configured")).toBe(false);
    expect(visibleNames(sessions, "configured", "", ["ComfyUI"])).toEqual(["ComfyUI"]);
  });
});
