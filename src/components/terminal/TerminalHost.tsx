import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Play, Search, X } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  acceptsTerminalInput,
  bufferDiscardNotice,
  isLive,
  ptyChromeLabel,
  stoppedHint,
} from "../../state/derivations";
import type { SessionView } from "../../state/session-view";
import type { HighlightRule } from "../../types/ui-preferences";
import {
  EMPTY_TERMINAL_RULES,
  TerminalRuleMarks,
  type TerminalRuleState,
} from "./terminal-rule-marks";
import { decodeBase64 } from "../../types/terminal";
import { useTerminalStream } from "../../app/useTerminalStream";
import {
  EMPTY_TERMINAL_SEARCH,
  TerminalBufferSearch,
  terminalSearchShortcut,
  type TerminalSearchState,
} from "./terminal-search";
import "./TerminalHost.css";

/**
 * Scrollback the renderer keeps, in lines.
 *
 * The backend keeps its own bounded scrollback (`docs/LOGGING.md` §8, 5 000
 * lines) and hands it over on attach; this is the renderer's copy of it, sized
 * to match so the two cannot disagree about how far back "scrollback" reaches.
 * One is memory in Rust, the other in the WebView, and a terminal that grows
 * either without a bound is the leak §14 rules out.
 */
const SCROLLBACK_LINES = 5_000;
const NO_HIGHLIGHT_RULES: readonly HighlightRule[] = [];

/**
 * The V2 terminal palette (`docs/DESIGN_SPEC_EXTRACTED.md` §1.2).
 *
 * Only the surfaces, the default text and the cursor are set: a shell's own
 * ANSI colours (what `ls`, `git` and a build tool paint with) come from the
 * terminal emulator's standard palette, and inventing a bespoke one would make
 * a familiar tool look unfamiliar.
 */
const THEME: ITheme = {
  background: "#090a0d",
  foreground: "#d7d8d4",
  cursor: "#c5ccd6",
  cursorAccent: "#090a0d",
  selectionBackground: "rgba(197, 204, 214, 0.25)",
};

export interface TerminalHostProps {
  session: SessionView;
  /** Whether a backend is answering this workspace at all. */
  live: boolean;
  /** Start the selected session. In preview mode the caller surfaces a notice. */
  onStart: () => void;
  /**
   * A request to put the keyboard in this terminal (#62).
   *
   * A counter rather than a boolean: "focus it" is an event, and two creations
   * in a row have to be two events. `0` is "nobody has asked yet", which is
   * what keeps the terminal from grabbing the keyboard when the app opens.
   */
  focusRequest?: number;
  /** Display-only literal rules; lifecycle status and stream bytes stay separate. */
  highlightRules?: readonly HighlightRule[];
}

/**
 * The dominant terminal host (UI_STYLE_GUIDE §7).
 *
 * With a backend this is a real terminal: xterm.js renders the session's PTY
 * stream, keystrokes travel back through `terminal_write`, and the view's size
 * is forwarded once it has settled. xterm.js owns no process and no PTY — the
 * session does, in the backend — which is what makes selecting another session,
 * switching tabs or hiding the window a *view* operation that cannot disturb a
 * running shell.
 *
 * Without a backend (the browser preview, and the moment before the first
 * listing returns) it renders the fixture preview stream. That is the only
 * remaining fake, it is unreachable while a backend is answering, and it is
 * what keeps the shell comparable to the reference images.
 */
export default function TerminalHost({
  session,
  live,
  onStart,
  focusRequest = 0,
  highlightRules = NO_HIGHLIGHT_RULES,
}: TerminalHostProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  /** Re-measure the surface and report its size. Set by the mount effect. */
  const refitRef = useRef<(() => void) | null>(null);
  /** The newest focus request this pane has honoured. */
  const honouredFocus = useRef(0);
  const searchRef = useRef<TerminalBufferSearch | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const ruleMarksRef = useRef<TerminalRuleMarks | null>(null);
  const rulesRef = useRef(highlightRules);
  const [ruleReport, setRuleReport] = useState<{
    sessionId: string;
    runId: string | null;
    state: TerminalRuleState;
  } | null>(null);
  const [searchReport, setSearchReport] = useState<{
    sessionId: string;
    runId: string | null;
    state: TerminalSearchState;
  } | null>(null);

  const running = session.runtime.status === "running";
  const runId = session.runtime.runId ?? null;
  // Mask the previous emulator's results during the render before effect cleanup.
  const search =
    live && searchReport?.sessionId === session.config.id && searchReport.runId === runId
      ? searchReport.state
      : EMPTY_TERMINAL_SEARCH;
  const ruleMarks =
    live && ruleReport?.sessionId === session.config.id && ruleReport.runId === runId
      ? ruleReport.state
      : EMPTY_TERMINAL_RULES;

  useEffect(() => {
    rulesRef.current = highlightRules;
    ruleMarksRef.current?.setRules(highlightRules);
  }, [highlightRules]);

  const stream = useTerminalStream(live ? session.config.id : null, runId, live, {
    onAttach: (attachment) => {
      const term = termRef.current;
      if (term === null) {
        return;
      }
      // Attaching means "here is the stream from as far back as it is
      // retained": the surface is reset and the scrollback replayed, so the
      // view never keeps showing bytes from a run it is no longer attached
      // to.
      term.reset();
      searchRef.current?.invalidate();
      ruleMarksRef.current?.invalidate();
      for (const chunk of attachment.chunks) {
        term.write(decodeBase64(chunk.data));
      }
      // Report the new emulator's geometry after replay as well as on layout.
      refitRef.current?.();
    },
    onData: (bytes) => termRef.current?.write(bytes),
  });

  // A session or run gets its own emulator. xterm.reset() leaves pending
  // writes and parser state intact, so reusing it would mix streams on a switch.
  // The ref is how an emulator's input listener reaches its current stream.
  const streamRef = useRef(stream);
  useEffect(() => {
    streamRef.current = stream;
  }, [stream]);

  // Whether this pane takes typing at all. A supervised service has no stdin
  // to type into and the backend refuses every byte (with a test that says so),
  // so offering the input would answer each keystroke with a refusal notice —
  // and a terminal that is not running has nothing to type into either. The
  // gate is also what keeps a keystroke from being swallowed before the
  // attachment resolves: until the view is attached, nothing can deliver it.
  const canType = live && acceptsTerminalInput(session.config, session.runtime) && stream.attached;
  const canTypeRef = useRef(canType);
  useEffect(() => {
    canTypeRef.current = canType;
    const term = termRef.current;
    if (term !== null) {
      term.options.disableStdin = !canType;
      // A blinking caret is the emulator's own "ready for input" signal, so a
      // pane that refuses typing does not blink it — otherwise the pane says
      // "type here" in the one way the chrome label cannot contradict.
      term.options.cursorBlink = canType;
    }
  }, [canType]);

  /**
   * Put the keyboard in the terminal the user just asked for (story 8).
   *
   * Honoured once per request, and only once the pane can actually take
   * typing: a keystroke sent before the attachment resolves would be refused
   * by the backend, so focusing earlier would put the caret somewhere that
   * swallows the next key. The counter is why two creations in a row are two
   * focuses, and why a request made while the Logs tab was showing is still
   * honoured when the terminal comes back.
   */
  useEffect(() => {
    if (!canType || focusRequest <= honouredFocus.current) {
      return;
    }
    honouredFocus.current = focusRequest;
    termRef.current?.focus();
  }, [canType, focusRequest]);

  useEffect(() => {
    if (search.open) {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [search.open]);

  useEffect(() => {
    if (!live) {
      return;
    }
    const container = containerRef.current;
    if (container === null) {
      return;
    }

    const term = new Terminal({
      scrollback: SCROLLBACK_LINES,
      // xterm 5.5 gates registerDecoration behind its proposed API opt-in.
      allowProposedApi: true,
      fontFamily: '"IBM Plex Mono", "Cascadia Mono", ui-monospace, Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.55,
      cursorBlink: canTypeRef.current,
      theme: THEME,
      // One pane, two very different byte sources, and only one of them has a
      // line discipline. An interactive terminal is hosted on a ConPTY, which
      // translates the shell's `\n` to `\r\n` on the way out — the same thing a
      // console does — so its output already returns to column 0. A supervised
      // service's stdout is a plain pipe, where nothing performs that
      // translation: PowerShell's `Write-Host` arrives as a bare `\n`, and the
      // terminal rule for a bare `\n` is "down one line, same column", which
      // renders a service's log as a staircase.
      //
      // The conversion belongs here rather than in the buffer: the captured log
      // is evidence of what the process actually wrote, and rewriting it would
      // make the file disagree with the process that produced it. This is a
      // rendering convention, so it is set on the renderer. It is a no-op on
      // the ConPTY path, which has no bare `\n` left to convert.
      convertEol: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    term.options.disableStdin = !canTypeRef.current;
    termRef.current = term;
    const sessionId = session.config.id;
    const searchController = new TerminalBufferSearch(term, (state) => {
      setSearchReport({ sessionId, runId, state });
    });
    searchRef.current = searchController;
    const ruleController = new TerminalRuleMarks(term, rulesRef.current, (state) => {
      setRuleReport({ sessionId, runId, state });
    });
    ruleMarksRef.current = ruleController;

    // Only reached when the pane takes input at all (`disableStdin` above);
    // when it opens, every keystroke it forwards is one the backend accepts.
    //
    // Ctrl+C needs no special path here: xterm sends the byte a terminal sends
    // (0x03) through the same route as any other key, and the backend raises it
    // as an interrupt for the shell's process group. Interrupting is not
    // closing the session (spec §7) — that is the Stop action.
    const input = term.onData((data) => streamRef.current.send(data));

    const sync = () => {
      if (container.clientWidth === 0 || container.clientHeight === 0) {
        // A hidden or not-yet-laid-out container has no geometry to fit to;
        // fitting anyway would report a size the view does not have.
        return;
      }
      fit.fit();
      streamRef.current.resize(term.cols, term.rows);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(container);
    refitRef.current = sync;
    sync();

    return () => {
      refitRef.current = null;
      observer.disconnect();
      input.dispose();
      searchController.dispose();
      searchRef.current = null;
      ruleController.dispose();
      ruleMarksRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [live, session.config.id, runId]);

  useEffect(() => {
    const el = previewRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [session.config.id, session.lines]);

  const discardNotice = bufferDiscardNotice(session.runtime);
  const stateText =
    discardNotice ??
    (stream.gapped ? "部分输出缺失" : null) ??
    stream.error ??
    (running ? "connected" : session.runtime.status);

  const openSearch = () => {
    searchRef.current?.open();
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  };
  const closeSearch = () => {
    searchRef.current?.close();
    termRef.current?.focus();
  };

  return (
    <div
      className="terminal-host"
      onKeyDownCapture={(event) => {
        if (!live) return;
        const action = terminalSearchShortcut(event.nativeEvent, search.open);
        if (action === null) return;
        // Capture before xterm's textarea handles the key. No other key is
        // intercepted here, including Ctrl+C and Escape with search closed.
        event.preventDefault();
        event.stopPropagation();
        if (action === "open") openSearch();
        else closeSearch();
      }}
    >
      <div className="terminal-host__chrome">
        <p className="terminal-host__mode">{ptyChromeLabel(session.config, session.runtime)}</p>
        <div className="terminal-host__chrome-actions">
          {live && ruleMarks.enabled && (
            <div className="terminal-host__rule-navigation" role="group" aria-label="终端文字标记">
              <span className="terminal-host__rule-count" role="status" aria-live="polite">
                文字标记{" "}
                {ruleMarks.active < 0
                  ? `${ruleMarks.total}${ruleMarks.limited ? "+" : ""}`
                  : `${ruleMarks.active + 1} / ${ruleMarks.total}${ruleMarks.limited ? "+" : ""}`}
              </span>
              <button
                type="button"
                className="terminal-host__search-button"
                aria-label="上一处文字标记"
                title="上一处文字标记（仅滚动，保留选区）"
                disabled={ruleMarks.total === 0}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => ruleMarksRef.current?.move(-1)}
              >
                <ArrowUp size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="terminal-host__search-button"
                aria-label="下一处文字标记"
                title="下一处文字标记（仅滚动，保留选区）"
                disabled={ruleMarks.total === 0}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => ruleMarksRef.current?.move(1)}
              >
                <ArrowDown size={13} aria-hidden="true" />
              </button>
            </div>
          )}
          {live && (
            <button
              type="button"
              className="terminal-host__search-button"
              aria-label="查找终端输出（Ctrl+F）"
              aria-expanded={search.open}
              title="查找终端输出（Ctrl+F）"
              onClick={openSearch}
            >
              <Search size={13} aria-hidden="true" />
              查找
            </button>
          )}
          <p className="terminal-host__state" title={stream.error ?? undefined}>
            {stateText}
          </p>
        </div>
        {live && search.open && (
          <div className="terminal-host__search" role="search" aria-label="终端查找">
            <div className="terminal-host__search-row">
              <input
                ref={searchInputRef}
                className="terminal-host__search-input"
                aria-label="在当前保留缓冲中查找（不区分大小写）"
                placeholder="查找终端输出"
                value={search.query}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => searchRef.current?.find(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  searchRef.current?.move(event.shiftKey ? -1 : 1);
                }}
              />
              <span className="terminal-host__search-count" role="status" aria-live="polite">
                {!search.query
                  ? ""
                  : search.total === 0
                    ? "无匹配"
                    : search.active < 0
                      ? `${search.total}${search.limited ? "+" : ""} 处`
                      : `${search.active + 1} / ${search.total}${search.limited ? "+" : ""}`}
              </span>
              <button
                type="button"
                className="terminal-host__search-button"
                aria-label="上一处匹配（Shift+Enter）"
                title="上一处（Shift+Enter）"
                disabled={search.total === 0}
                onClick={() => searchRef.current?.move(-1)}
              >
                <ArrowUp size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="terminal-host__search-button"
                aria-label="下一处匹配（Enter）"
                title="下一处（Enter）"
                disabled={search.total === 0}
                onClick={() => searchRef.current?.move(1)}
              >
                <ArrowDown size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="terminal-host__search-button"
                aria-label="关闭查找并返回终端（Esc）"
                title="关闭查找（Esc）"
                onClick={closeSearch}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="terminal-host__search-scope">
              仅当前保留缓冲 · 不区分大小写 · 高亮当前匹配
            </p>
            {search.limited && (
              <p className="terminal-host__search-scope">
                仅显示前 {search.total} 处，请缩小关键词
              </p>
            )}
          </div>
        )}
      </div>

      {live && ruleMarks.notice && (
        <p className="terminal-host__rule-notice" role="status">
          {ruleMarks.notice}
        </p>
      )}

      {live ? (
        <div
          className="terminal-host__body terminal-host__body--xterm"
          ref={containerRef}
          data-testid="terminal-surface"
          onPointerDownCapture={() => searchRef.current?.releaseSelection()}
        />
      ) : (
        <div className="terminal-host__body" ref={previewRef}>
          {(session.lines ?? []).map((line, index) => (
            <div key={index} className={`terminal-host__line terminal-host__line--${line.kind}`}>
              {line.text}
            </div>
          ))}
          {running && (
            <div className="terminal-host__prompt-line">
              <span className="terminal-host__prompt">{promptFor(session)}</span>
              <span className="terminal-host__caret" aria-hidden="true" />
            </div>
          )}
        </div>
      )}

      {!isLive(session.runtime.status) && (
        <div className="terminal-host__overlay">
          <div className="terminal-host__overlay-card">
            <p className="terminal-host__overlay-title">会话未运行</p>
            <p className="terminal-host__overlay-hint">{stoppedHint(session)}</p>
            <button
              type="button"
              className="btn btn--primary btn--sm terminal-host__overlay-button"
              onClick={onStart}
            >
              <Play size={14} />
              启动 {session.config.name}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Shell prompt for the preview stream (`PS D:\Work>` / `sillytavern $`). */
function promptFor(session: SessionView): string {
  if (session.config.sessionType === "terminal") {
    return `PS ${session.config.cwd ?? ""}>`;
  }
  return `${session.config.id} $`;
}
