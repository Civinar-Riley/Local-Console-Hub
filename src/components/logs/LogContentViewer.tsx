import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Pause, Play, RefreshCw, X } from "lucide-react";
import { useLogContent } from "../../app/useLogContent";
import { findTextMatches, logDisplayText } from "../../state/log-content";
import { findRuleMatches } from "../../state/highlight-rules";
import type { HighlightRule } from "../../types/ui-preferences";
import HighlightedLogText from "./HighlightedLogText";
import "./LogContentViewer.css";

interface LogContentViewerProps {
  sessionId: string;
  runId?: string;
  label: string;
  active: boolean;
  onClose: () => void;
  highlightRules?: readonly HighlightRule[];
}

const NO_RULES: readonly HighlightRule[] = [];

export default function LogContentViewer({
  sessionId, runId, label, active, onClose, highlightRules = NO_RULES,
}: LogContentViewerProps) {
  const { content, busy, error, resetNotice, loadMore, reload } = useLogContent(sessionId, runId, active);
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [onlyMatching, setOnlyMatching] = useState(false);
  const [following, setFollowing] = useState(true);
  const [selected, setSelected] = useState(0);
  const [selectedRule, setSelectedRule] = useState(0);
  const viewport = useRef<HTMLPreElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const text = useMemo(() => logDisplayText(content?.text ?? ""), [content?.text]);
  const display = useMemo(() => onlyMatching && query
    ? text.split("\n").filter((line) => findTextMatches(line, query, matchCase).length > 0).join("\n")
    : text, [matchCase, onlyMatching, query, text]);
  const matches = useMemo(() => findTextMatches(display, query, matchCase), [display, matchCase, query]);
  const ruleResult = useMemo(() => findRuleMatches(display, highlightRules), [display, highlightRules]);
  const selectedIndex = matches.length ? selected % matches.length : 0;
  const ruleIndex = ruleResult.matches.length ? selectedRule % ruleResult.matches.length : 0;

  useEffect(() => {
    if (following && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [display, following]);

  useEffect(() => {
    if (query) viewport.current?.querySelector('[data-match="0"]')?.scrollIntoView({ block: "nearest" });
  }, [query, matchCase, onlyMatching]);

  const move = (direction: number) => {
    if (!matches.length) return;
    setFollowing(false);
    const next = (selectedIndex + direction + matches.length) % matches.length;
    setSelected(next);
    viewport.current?.querySelector(`[data-match="${next}"]`)?.scrollIntoView({ block: "nearest" });
  };
  const moveRule = (direction: number) => {
    if (!ruleResult.matches.length) return;
    setFollowing(false);
    const next = (ruleIndex + direction + ruleResult.matches.length) % ruleResult.matches.length;
    setSelectedRule(next);
    viewport.current?.querySelector(`[data-rule-match="${next}"]`)?.scrollIntoView({ block: "nearest" });
  };

  return (
    <section className="log-content" aria-label={`${label}日志内容`} onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        input.current?.focus();
      }
    }}>
      <div className="log-content__heading">
        <strong>{label}</strong>
        <button className="btn btn--ghost btn--icon-sm" type="button" aria-label="关闭日志查看" onClick={onClose}><X size={14} /></button>
      </div>
      <div className="log-content__toolbar">
        <input ref={input} className="log-content__search" aria-label="搜索已读取日志" placeholder="搜索已读取日志" value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); if (event.target.value) setFollowing(false); }} onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
          if (event.key === "Escape") { event.preventDefault(); setQuery(""); viewport.current?.focus(); }
        }} />
        <span className="log-content__count" role="status">{matches.length ? `${selectedIndex + 1}/${matches.length}${matches.length === 2000 ? "+" : ""}` : query ? "无匹配" : "输入关键词"}</span>
        <button type="button" className="btn btn--ghost btn--icon-sm" disabled={!matches.length} aria-label="上一处日志匹配" onClick={() => move(-1)}><ArrowUp size={14} /></button>
        <button type="button" className="btn btn--ghost btn--icon-sm" disabled={!matches.length} aria-label="下一处日志匹配" onClick={() => move(1)}><ArrowDown size={14} /></button>
        <label><input type="checkbox" checked={matchCase} onChange={(event) => { setMatchCase(event.target.checked); setSelected(0); }} />区分大小写</label>
        <label><input type="checkbox" checked={onlyMatching} onChange={(event) => { setOnlyMatching(event.target.checked); setSelected(0); }} />只看匹配行</label>
      </div>
      {highlightRules.length > 0 && <div className="log-content__rules" aria-label="日志文字标记">
        <span className="log-content__count" role="status">文字标记 {ruleResult.matches.length ? `${ruleIndex + 1}/${ruleResult.matches.length}${ruleResult.limited ? "+" : ""}` : "0"}</span>
        <button type="button" className="btn btn--ghost btn--icon-sm" disabled={!ruleResult.matches.length} aria-label="上一条日志文字标记" onClick={() => moveRule(-1)}><ArrowUp size={14} /></button>
        <button type="button" className="btn btn--ghost btn--icon-sm" disabled={!ruleResult.matches.length} aria-label="下一条日志文字标记" onClick={() => moveRule(1)}><ArrowDown size={14} /></button>
        <span>仅提示文字命中，不代表实际故障{onlyMatching && query ? " · 仅当前匹配行" : ""}{ruleResult.limited ? " · 仅标出前 2000 处" : ""}</span>
      </div>}
      <p className="log-content__scope">
        {content ? `已读取至 ${content.page.nextOffset.toLocaleString()} / ${content.page.totalBytes.toLocaleString()} 字节 · ${content.page.endOfFile ? "到达本次读取的文件末尾" : "后续内容尚未搜索"}` : "正在读取日志"}
        {content?.omitted ? " · 较早内容已移出显示范围，搜索仅覆盖当前保留内容" : " · 搜索仅覆盖已读取内容"}
        {matches.length === 2000 ? " · 仅标出前 2000 处匹配，请缩小关键词范围" : ""}
      </p>
      {resetNotice && <p className="log-content__notice">文件长度已变小，已从头重新读取。</p>}
      {error && <p role="alert" className="log-content__notice">{error}{content ? " · 已显示内容保留，当前未继续读取" : ""}</p>}
      <pre ref={viewport} tabIndex={0} className="log-content__body" aria-label="已读取日志文本" onScroll={() => {
        const node = viewport.current;
        if (node && node.scrollHeight - node.scrollTop - node.clientHeight > 32) setFollowing(false);
      }}>{display ? <HighlightedLogText text={display} matches={matches} selected={selectedIndex} ruleMatches={ruleResult.matches} selectedRule={ruleIndex} /> : busy ? "读取中…" : query && onlyMatching ? "已读取内容中没有匹配行" : error ? "" : "日志文件当前为空"}</pre>
      <div className="log-content__footer">
        <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => void reload()}><RefreshCw size={13} />重新读取</button>
        {content && !content.page.endOfFile && <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => void loadMore()}>{busy ? "读取中" : "读取下一段"}</button>}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setFollowing((value) => !value)}>{following ? <Pause size={13} /> : <Play size={13} />}{following ? "暂停跟随" : "恢复跟随"}</button>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setFollowing(true); if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight; }}><ArrowDown size={13} />回到底部</button>
        {!following && <span className="log-content__scope">已暂停自动滚动，仍接收可读取的新内容</span>}
      </div>
    </section>
  );
}
