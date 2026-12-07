import { ArrowRight, FolderOpen, Globe, Play, RotateCw, Search, Square, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { containDialogFocus } from "../dialog/useDialogFocus";
import {
  clampPaletteIndex,
  movePaletteIndex,
  paletteCommands,
  type PaletteCommand,
} from "../../state/command-palette";
import type { SessionView } from "../../state/session-view";
import type { PaletteCommandAction } from "../../state/command-palette";
import "./CommandPalette.css";

export interface CommandPaletteActions {
  start: (sessionId: string) => void;
  stop: (sessionId: string) => void;
  restart: (sessionId: string) => void;
  openUrl: (sessionId: string) => void;
  openDirectory: (sessionId: string) => void;
}

export interface CommandPaletteProps {
  open: boolean;
  sessions: readonly SessionView[];
  selectedSessionId: string;
  live: boolean;
  actions: CommandPaletteActions;
  onSelectSession: (sessionId: string) => void;
  onClose: () => void;
  pendingSessionIds?: ReadonlySet<string>;
  closingSessionIds?: ReadonlySet<string>;
}

const ACTION_KEYS: Record<Exclude<PaletteCommandAction, "switch">, keyof CommandPaletteActions> = {
  start: "start",
  stop: "stop",
  restart: "restart",
  "open-url": "openUrl",
  "open-directory": "openDirectory",
};

/** Keyboard-first access to existing session actions; it does not create new commands. */
export default function CommandPalette({
  open,
  sessions,
  selectedSessionId,
  live,
  actions,
  onSelectSession,
  onClose,
  pendingSessionIds,
  closingSessionIds,
}: CommandPaletteProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const close = () => {
    // Reset in the user action that closes the palette, rather than in an
    // effect after `open` changes. This keeps the next opening clean without
    // setting state from an effect.
    setQuery("");
    setActiveIndex(0);
    onClose();
  };

  useLayoutEffect(() => {
    closeRef.current = close;
  });

  useLayoutEffect(() => {
    if (!open || dialog.current === null) return;
    return containDialogFocus(dialog.current, ".command-palette__input", () => closeRef.current());
  }, [open]);

  const commands = useMemo(
    () =>
      paletteCommands(sessions, {
        query,
        selectedSessionId,
        live,
        pendingSessionIds,
        closingSessionIds,
      }),
    [sessions, query, selectedSessionId, live, pendingSessionIds, closingSessionIds],
  );

  const activeIndexForCommands = clampPaletteIndex(activeIndex, commands.length);
  const activeCommand = commands[activeIndexForCommands];

  useLayoutEffect(() => {
    if (!open || activeCommand === undefined) return;
    dialog.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeCommand]);

  if (!open) return null;

  const execute = (command: PaletteCommand | undefined) => {
    if (command === undefined || command.disabledReason !== null) return;
    // Close first. If an action opens a confirmation dialog, the palette's focus
    // cleanup then sees the new dialog instead of restoring focus over it.
    close();
    if (command.action === "switch") {
      onSelectSession(command.sessionId);
      return;
    }
    actions[ACTION_KEYS[command.action]](command.sessionId);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" && commands.length > 0) {
      event.preventDefault();
      setActiveIndex(movePaletteIndex(activeIndexForCommands, 1, commands.length));
    } else if (event.key === "ArrowUp" && commands.length > 0) {
      event.preventDefault();
      setActiveIndex(movePaletteIndex(activeIndexForCommands, -1, commands.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      execute(activeCommand);
    }
  };

  return (
    <div
      className="command-palette__backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialog}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        onKeyDown={onKeyDown}
      >
        <div className="command-palette__head">
          <div>
            <h2 id="command-palette-title" className="command-palette__title">
              命令面板
            </h2>
            <p className="command-palette__hint">搜索会话，再选择已有操作</p>
          </div>
          <button
            type="button"
            className="command-palette__close"
            aria-label="关闭命令面板"
            title="关闭命令面板（Esc）"
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="command-palette__search-wrap">
          <Search size={15} aria-hidden="true" className="command-palette__search-icon" />
          <input
            className="command-palette__input"
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索名称、用途、ID或操作"
            aria-label="搜索命令"
            aria-controls="command-palette-results"
            aria-activedescendant={activeCommand ? `command-${activeCommand.id}` : undefined}
            autoComplete="off"
          />
        </div>
        <div className="command-palette__meta" aria-live="polite">
          <span>{commands.length} 个结果</span>
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
        </div>
        <div id="command-palette-results" className="command-palette__results" role="listbox">
          {commands.length === 0 ? (
            <p className="command-palette__empty">没有符合条件的会话或操作。</p>
          ) : (
            commands.map((command, index) => {
              const disabled = command.disabledReason !== null;
              const active = index === activeIndexForCommands;
              return (
                <button
                  key={command.id}
                  id={`command-${command.id}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`command-palette__item${active ? " command-palette__item--active" : ""}${disabled ? " command-palette__item--disabled" : ""}`}
                  disabled={disabled}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => execute(command)}
                >
                  <span className="command-palette__item-icon" aria-hidden="true">
                    <CommandIcon action={command.action} />
                  </span>
                  <span className="command-palette__item-main">
                    <span className="command-palette__item-top">
                      <span className="command-palette__item-label">{command.label}</span>
                      <span className="command-palette__item-session">{command.sessionName}</span>
                    </span>
                    <span className="command-palette__item-description">
                      {command.disabledReason ?? command.description}
                    </span>
                  </span>
                  {active && !disabled && <ArrowRight size={14} aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

function CommandIcon({ action }: { action: PaletteCommandAction }) {
  if (action === "start") return <Play size={14} />;
  if (action === "stop") return <Square size={14} />;
  if (action === "restart") return <RotateCw size={14} />;
  if (action === "open-url") return <Globe size={14} />;
  if (action === "open-directory") return <FolderOpen size={14} />;
  return <ArrowRight size={14} />;
}
