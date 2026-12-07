import { useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  FolderPlus,
  Layers,
  Play,
  Plus,
  Search,
  Square,
  Terminal,
} from "lucide-react";
import {
  formatDuration,
  matchesSidebarStatusFilter,
  sessionStatusBadge,
  sidebarRowMeta,
  SIDEBAR_STATUS_FILTER_OPTIONS,
  sidebarStatusFilterLabel,
  type SessionGroup,
  type SidebarStatusFilter,
} from "../../state/derivations";
import {
  ownerLabel,
  pathLabel,
  pidLabel,
  processLabel,
  UNAVAILABLE_LABEL,
  type PortGroup,
  type SidebarView,
} from "../../state/ports";
import type { SessionView } from "../../state/session-view";
import { isPresent } from "../../types/runtime";
import "./Sidebar.css";

/**
 * Whether a session group shows its rows (#113).
 *
 * `collapsed` is the groups the user folded. An id that is absent is expanded,
 * which is how the rail starts. Search is applied before these groups arrive,
 * so a group that still has rows under a non-empty query contains a match and
 * opens for that search only. The set is not rewritten; an empty query reads
 * it again, and a query that matches nothing in the group leaves it folded.
 */
export function sessionGroupExpanded(
  collapsed: ReadonlySet<string>,
  groupId: string,
  query: string,
  rowCount: number,
): boolean {
  if (query.trim() !== "" && rowCount > 0) return true;
  return !collapsed.has(groupId);
}

/**
 * The collapse set after the group title is activated.
 *
 * The choice follows the rows on screen. A search can hold a folded group
 * open; the title then already reads as expanded, so activating it records
 * collapsed instead of toggling the stored choice back to expanded.
 */
export function sessionGroupAfterTitleToggle(
  collapsed: ReadonlySet<string>,
  groupId: string,
  query: string,
  rowCount: number,
): Set<string> {
  const next = new Set(collapsed);
  if (sessionGroupExpanded(collapsed, groupId, query, rowCount)) next.add(groupId);
  else next.delete(groupId);
  return next;
}

/** Accessible name for a group title: the group, and whether it is open. */
export function sessionGroupToggleName(label: string, expanded: boolean): string {
  return `${label}，${expanded ? "已展开" : "已折叠"}`;
}

/**
 * Port groups folded the first time this rail shows the ports view (#114).
 *
 * External is the long list, so it starts folded. Managed and unavailable
 * start open. The same disclosure helpers as session groups decide a search
 * and title click; port IDs use a `port:` prefix in the shared collapse list
 * so they cannot collide with scene IDs.
 */
export function initialCollapsedPortGroups(): ReadonlySet<string> {
  return new Set(["port:external"]);
}

/** Port groups share the controlled collapse list without colliding with scenes. */
export function portGroupCollapseId(groupId: string): string {
  return `port:${groupId}`;
}

/** Reorders only eligible IDs in place, leaving every other ID at its position. */
export function moveSessionOrder(
  sessionOrder: readonly string[],
  reorderableIds: readonly string[],
  sessionId: string,
  direction: -1 | 1,
): string[] {
  const ids = [...reorderableIds];
  const index = ids.indexOf(sessionId);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= ids.length) return [...sessionOrder];
  [ids[index], ids[target]] = [ids[target]!, ids[index]!];

  const reorderable = new Set(reorderableIds);
  const next = [...sessionOrder];
  let cursor = 0;
  for (let slot = 0; slot < next.length; slot += 1) {
    if (reorderable.has(next[slot]!)) {
      const replacement = ids[cursor];
      if (replacement !== undefined) next[slot] = replacement;
      cursor += 1;
    }
  }
  next.push(...ids.slice(cursor));
  return next;
}

/** Applies the persisted order only to ungrouped, saved configured sessions. */
export function orderedConfiguredSessions(
  items: readonly SessionView[],
  sessionOrder: readonly string[],
): SessionView[] {
  const ordered = [...items];
  const positions: number[] = [];
  const movable: SessionView[] = [];
  ordered.forEach((item, index) => {
    if (item.config.temporary !== true) {
      positions.push(index);
      movable.push(item);
    }
  });
  const orderIndex = new Map(sessionOrder.map((id, index): [string, number] => [id, index]));
  movable.sort((left, right) => {
    const leftIndex = orderIndex.get(left.config.id) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = orderIndex.get(right.config.id) ?? Number.MAX_SAFE_INTEGER;
    return leftIndex - rightIndex;
  });
  positions.forEach((position, index) => {
    ordered[position] = movable[index]!;
  });
  return ordered;
}

export type SidebarSessionSort = "order" | "name";

/** Applies local status and name filters while preserving the incoming group order. */
export function filterAndSortSessionGroups(
  groups: readonly SessionGroup[],
  statusFilter: SidebarStatusFilter,
  sort: SidebarSessionSort,
  sessionOrder: readonly string[],
): SessionGroup[] {
  return groups
    .map((entry) => {
      const ordered =
        entry.group.id === "configured"
          ? orderedConfiguredSessions(entry.items, sessionOrder)
          : entry.items;
      const filtered = ordered.filter((item) => matchesSidebarStatusFilter(item, statusFilter));
      const items =
        sort === "name"
          ? [...filtered].sort((left, right) =>
              left.config.name.localeCompare(right.config.name, "zh-CN", {
                numeric: true,
                sensitivity: "base",
              }),
            )
          : filtered;
      return { ...entry, items };
    })
    .filter((entry) => entry.items.length > 0);
}

/** Whether the current selection remains in the groups after filtering. */
export function selectedSessionIsHidden(
  selectedId: string,
  groups: readonly SessionGroup[],
): boolean {
  return (
    selectedId !== "" &&
    !groups.some((entry) => entry.items.some((item) => item.config.id === selectedId))
  );
}

/** Explicitly names the still-open workspace when its row is filtered out. */
export function selectedSessionHiddenNote(selectedId: string): string {
  return `当前查看对象：会话 ${selectedId}（已被侧栏筛选隐藏）`;
}

export interface SidebarProps {
  groups: SessionGroup[];
  selectedId: string;
  now: Date;
  summary: string;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (sessionId: string) => void;
  /** The quick entry (#62): one click, one interactive terminal. */
  onAdd: () => void;
  /** The secondary entry (#64): a form, then a saved application. */
  onAddApplication: () => void;
  onManageGroups?: () => void;
  /** Receives the original scene identity, independent of search results. */
  onGroupAction?: (groupId: string, action: "start" | "stop") => void;
  groupBusy?: boolean;
  /** Which list the rail is showing. Defaults to the managed-session list. */
  view?: SidebarView;
  onViewChange?: (view: SidebarView) => void;
  portSummary?: string;
  portQuery?: string;
  onPortQueryChange?: (query: string) => void;
  portGroups?: PortGroup[];
  selectedPortKey?: string;
  onSelectPort?: (key: string) => void;
  portEmpty?: string | null;
  sessionOrder?: string[];
  onSessionOrderChange?: (sessionOrder: string[]) => void;
  collapsedGroupIds?: string[];
  onCollapsedGroupIdsChange?: (ids: string[]) => void;
}

/** The compact grouped session rail (UI_STYLE_GUIDE §4). */
export default function Sidebar({
  groups,
  selectedId,
  now,
  summary,
  query,
  onQueryChange,
  onSelect,
  onAdd,
  onAddApplication,
  onManageGroups,
  onGroupAction,
  groupBusy = false,
  view = "sessions",
  onViewChange,
  portSummary = "",
  portQuery = "",
  onPortQueryChange,
  portGroups = [],
  selectedPortKey = "",
  onSelectPort,
  portEmpty = null,
  sessionOrder,
  onSessionOrderChange,
  collapsedGroupIds,
  onCollapsedGroupIdsChange,
}: SidebarProps) {
  const ports = view === "ports";
  const [localCollapsedGroupIds, setLocalCollapsedGroupIds] = useState<ReadonlySet<string>>(() =>
    initialCollapsedPortGroups(),
  );
  const [localSessionOrder, setLocalSessionOrder] = useState<string[]>([]);
  const currentCollapsedGroupIds =
    collapsedGroupIds === undefined ? localCollapsedGroupIds : new Set(collapsedGroupIds);
  const currentSessionOrder = sessionOrder ?? localSessionOrder;
  const [statusFilter, setStatusFilter] = useState<SidebarStatusFilter>("all");
  const [sort, setSort] = useState<SidebarSessionSort>("order");
  const filteredGroups = useMemo(
    () => filterAndSortSessionGroups(groups, statusFilter, sort, currentSessionOrder),
    [groups, statusFilter, sort, currentSessionOrder],
  );
  const matchingCount = filteredGroups.reduce((count, entry) => count + entry.items.length, 0);
  const selectedHidden = !ports && selectedSessionIsHidden(selectedId, filteredGroups);
  const emptyConditions = [
    query.trim() ? `关键词“${query.trim()}”` : "",
    statusFilter === "all" ? "" : `状态“${sidebarStatusFilterLabel(statusFilter)}”`,
  ].filter(Boolean);
  const emptyMessage =
    matchingCount > 0
      ? ""
      : emptyConditions.length === 0
        ? "还没有会话"
        : `没有符合条件的会话（${emptyConditions.join("、")}）。`;

  const changeCollapsedGroupIds = (next: ReadonlySet<string>) => {
    if (collapsedGroupIds === undefined) setLocalCollapsedGroupIds(new Set(next));
    onCollapsedGroupIdsChange?.([...next]);
  };

  const changeSessionOrder = (next: string[]) => {
    if (sessionOrder === undefined) setLocalSessionOrder(next);
    onSessionOrderChange?.(next);
  };
  return (
    <div className="sidebar">
      <div className="sidebar__head">
        <div>
          <div className="sidebar__switch" role="group" aria-label="侧栏视图">
            <button
              type="button"
              className={`sidebar__switch-btn${ports ? "" : " sidebar__switch-btn--current"}`}
              aria-pressed={!ports}
              onClick={() => onViewChange?.("sessions")}
            >
              受管会话
            </button>
            <button
              type="button"
              className={`sidebar__switch-btn${ports ? " sidebar__switch-btn--current" : ""}`}
              aria-pressed={ports}
              onClick={() => onViewChange?.("ports")}
            >
              端口
            </button>
          </div>
          <p className="sidebar__counts">{ports ? portSummary : summary}</p>
        </div>
        {!ports && (
          <button
            type="button"
            className="sidebar__add-icon"
            title="新建 PowerShell"
            aria-label="新建 PowerShell"
            onClick={onAdd}
          >
            <Plus size={14} />
          </button>
        )}
      </div>
      <div className="sidebar__search-controls">
        <div className="sidebar__search-wrap">
          <Search size={14} className="sidebar__search-icon" aria-hidden="true" />
          <input
            className="sidebar__search"
            type="search"
            placeholder={ports ? "搜索端口、进程、会话" : "搜索名称、端口、用途"}
            aria-label={ports ? "搜索端口" : "搜索会话"}
            value={ports ? portQuery : query}
            onChange={(event) =>
              ports ? onPortQueryChange?.(event.target.value) : onQueryChange(event.target.value)
            }
          />
        </div>
        {!ports && (
          <>
            <select
              className="sidebar__filter-select"
              aria-label="按状态筛选会话"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as SidebarStatusFilter)}
            >
              {SIDEBAR_STATUS_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <select
              className="sidebar__filter-select sidebar__sort-select"
              aria-label="会话排序方式"
              value={sort}
              onChange={(event) => setSort(event.target.value as SidebarSessionSort)}
            >
              <option value="order">默认顺序</option>
              <option value="name">名称排序</option>
            </select>
          </>
        )}
      </div>
      {!ports && (
        <div className="sidebar__filter-summary" aria-live="polite">
          <span>匹配 {matchingCount} 项</span>
          {selectedHidden && (
            <span className="sidebar__selection-hidden">
              {selectedSessionHiddenNote(selectedId)}
            </span>
          )}
        </div>
      )}
      {!ports && onManageGroups && (
        <button
          type="button"
          className="sidebar__manage-groups"
          onClick={onManageGroups}
          disabled={groupBusy}
        >
          <Layers size={13} aria-hidden="true" />
          场景分组
        </button>
      )}
      {ports ? (
        <div className="sidebar__groups">
          {portGroups.map((group) => {
            const collapseId = portGroupCollapseId(group.id);
            const expanded = sessionGroupExpanded(
              currentCollapsedGroupIds,
              collapseId,
              portQuery,
              group.rows.length,
            );
            return (
              <section key={group.id} className="sidebar__group">
                <header className="sidebar__group-head">
                  <h2 className="sidebar__group-title">
                    <button
                      type="button"
                      className="sidebar__group-toggle"
                      aria-expanded={expanded}
                      aria-label={sessionGroupToggleName(group.title, expanded)}
                      onClick={() =>
                        changeCollapsedGroupIds(
                          sessionGroupAfterTitleToggle(
                            currentCollapsedGroupIds,
                            collapseId,
                            portQuery,
                            group.rows.length,
                          ),
                        )
                      }
                    >
                      <ChevronRight
                        size={12}
                        className={`sidebar__group-chevron${
                          expanded ? " sidebar__group-chevron--open" : ""
                        }`}
                        aria-hidden="true"
                      />
                      {group.title}
                    </button>
                  </h2>
                  <span className="sidebar__group-hint">{group.hint}</span>
                </header>
                {expanded && (
                  <ul className="sidebar__rows">
                    {group.rows.map((row) => {
                      const process = processLabel(row.processName);
                      const pid = pidLabel(row.pid);
                      const path = pathLabel(row.programPath);
                      const owner = ownerLabel(row);
                      return (
                        <li key={row.key}>
                          <button
                            type="button"
                            className={`session-row port-row${row.key === selectedPortKey ? " session-row--selected" : ""}`}
                            aria-current={row.key === selectedPortKey ? "true" : undefined}
                            onClick={() => onSelectPort?.(row.key)}
                          >
                            <span className="session-row__main">
                              <span className="session-row__top">
                                <span className="session-row__name">{row.port}</span>
                                <span className="session-row__tail">{row.protocol}</span>
                              </span>
                              <span className="session-row__meta">
                                <span
                                  className={
                                    process === UNAVAILABLE_LABEL ? "port-row__muted" : undefined
                                  }
                                >
                                  {process}
                                </span>
                                <span
                                  className={`session-row__meta-part${
                                    pid === UNAVAILABLE_LABEL ? " port-row__muted" : ""
                                  }`}
                                >
                                  PID {pid}
                                </span>
                                <span
                                  className={`session-row__meta-part ${
                                    row.attribution === "session"
                                      ? "port-row__session"
                                      : "port-row__muted"
                                  }`}
                                >
                                  {owner}
                                </span>
                              </span>
                              <span className="port-row__path">{path}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
          {portEmpty && <p className="sidebar__empty">{portEmpty}</p>}
        </div>
      ) : (
        <div className="sidebar__groups">
          {filteredGroups.map((group) => {
            const expansionQuery =
              statusFilter === "all" ? query : query.trim() === "" ? "status" : query;
            const expanded = sessionGroupExpanded(
              currentCollapsedGroupIds,
              group.group.id,
              expansionQuery,
              group.items.length,
            );
            const items = group.items;
            const reorderableIds =
              group.group.id === "configured" &&
              statusFilter === "all" &&
              sort === "order" &&
              !query.trim()
                ? items
                    .filter((item) => item.config.temporary !== true)
                    .map((item) => item.config.id)
                : [];
            return (
              <section key={group.group.id} className="sidebar__group">
                <header className="sidebar__group-head">
                  <h2 className="sidebar__group-title">
                    <button
                      type="button"
                      className="sidebar__group-toggle"
                      aria-expanded={expanded}
                      aria-label={sessionGroupToggleName(group.group.label, expanded)}
                      onClick={() =>
                        changeCollapsedGroupIds(
                          sessionGroupAfterTitleToggle(
                            currentCollapsedGroupIds,
                            group.group.id,
                            expansionQuery,
                            group.items.length,
                          ),
                        )
                      }
                    >
                      <ChevronRight
                        size={12}
                        className={`sidebar__group-chevron${
                          expanded ? " sidebar__group-chevron--open" : ""
                        }`}
                        aria-hidden="true"
                      />
                      {group.group.label}
                    </button>
                  </h2>
                  {group.sceneId !== undefined && onGroupAction ? (
                    <span className="sidebar__group-actions">
                      <button
                        type="button"
                        className="sidebar__group-action"
                        aria-label={`启动整组 ${group.group.label}`}
                        title={`启动整组 ${group.group.label}`}
                        disabled={groupBusy}
                        onClick={() => onGroupAction(group.sceneId!, "start")}
                      >
                        <Play size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="sidebar__group-action"
                        aria-label={`停止整组 ${group.group.label}`}
                        title={`停止整组 ${group.group.label}`}
                        disabled={groupBusy}
                        onClick={() => onGroupAction(group.sceneId!, "stop")}
                      >
                        <Square size={12} aria-hidden="true" />
                      </button>
                    </span>
                  ) : (
                    <span className="sidebar__group-hint">{group.group.hint}</span>
                  )}
                </header>
                {expanded && (
                  <ul className="sidebar__rows">
                    {items.map((item) => {
                      const orderIndex = reorderableIds.indexOf(item.config.id);
                      const canReorder = orderIndex >= 0;
                      return (
                        <li
                          key={item.config.id}
                          className={canReorder ? "sidebar__session-entry" : undefined}
                        >
                          <SessionRow
                            item={item}
                            selected={item.config.id === selectedId}
                            now={now}
                            onSelect={onSelect}
                          />
                          {canReorder && (
                            <span className="sidebar__group-actions sidebar__session-order">
                              <button
                                type="button"
                                className="sidebar__group-action"
                                aria-label={`上移会话 ${item.config.name}`}
                                title={`上移会话 ${item.config.name}`}
                                disabled={orderIndex === 0}
                                onClick={() =>
                                  changeSessionOrder(
                                    moveSessionOrder(
                                      currentSessionOrder,
                                      reorderableIds,
                                      item.config.id,
                                      -1,
                                    ),
                                  )
                                }
                              >
                                <ArrowUp size={12} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="sidebar__group-action"
                                aria-label={`下移会话 ${item.config.name}`}
                                title={`下移会话 ${item.config.name}`}
                                disabled={orderIndex === reorderableIds.length - 1}
                                onClick={() =>
                                  changeSessionOrder(
                                    moveSessionOrder(
                                      currentSessionOrder,
                                      reorderableIds,
                                      item.config.id,
                                      1,
                                    ),
                                  )
                                }
                              >
                                <ArrowDown size={12} aria-hidden="true" />
                              </button>
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
          {matchingCount === 0 && <p className="sidebar__empty">{emptyMessage}</p>}
        </div>
      )}
      <div className="sidebar__foot">
        {ports ? (
          <p className="sidebar__foot-note">只查看占用，不结束进程。</p>
        ) : (
          <div className="sidebar__actions">
            {/* Spec #59 decision 7 keeps the two entries apart, and this is where
            the difference is visible: the first creates a terminal on the
            click and asks nothing, the second opens a form. The reference's
            mixed wording is what that decision cancels, so the labels are the
            plain ones. */}
            <button type="button" className="sidebar__add" onClick={onAdd}>
              <Terminal size={14} />
              <span className="sidebar__add-label">新建 PowerShell</span>
            </button>
            <button
              type="button"
              className="sidebar__add sidebar__add--secondary"
              onClick={onAddApplication}
            >
              <FolderPlus size={14} />
              <span className="sidebar__add-label">添加应用</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface SessionRowProps {
  item: SessionView;
  selected: boolean;
  now: Date;
  onSelect: (sessionId: string) => void;
}

/** One session row: status pip and name, never a decorative app icon. */
function SessionRow({ item, selected, now, onSelect }: SessionRowProps) {
  const { config, runtime } = item;
  const live =
    runtime.status === "running" &&
    (!runtime.launch ||
      (runtime.launch.serviceState === "confirmed" && runtime.launch.members.length > 0));
  const badge = sessionStatusBadge(runtime, item.busy ?? false);
  const tone = badge.tone;
  const pulse =
    runtime.status === "starting" ||
    runtime.status === "stopping" ||
    (runtime.status === "running" && (item.busy ?? false));
  const tail =
    live && isPresent(runtime.startedAt) ? formatDuration(runtime.startedAt, now) : badge.label;
  const meta = sidebarRowMeta(item);
  return (
    <button
      type="button"
      className={`session-row${selected ? " session-row--selected" : ""}`}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(config.id)}
    >
      <span className={`pip pip--${tone}${pulse ? " pip--pulse" : ""}`} aria-hidden="true" />
      <span className="session-row__main">
        <span className="session-row__top">
          <span className="session-row__name">{config.name}</span>
          <span className="session-row__tail">{tail}</span>
        </span>
        <span className="session-row__meta">
          {meta.map((chip, index) => (
            <span
              key={index}
              className={[
                index > 0 ? "session-row__meta-part" : "",
                chip.tone ? `session-row__chip--${chip.tone}` : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              {chip.text}
            </span>
          ))}
        </span>
      </span>
    </button>
  );
}
