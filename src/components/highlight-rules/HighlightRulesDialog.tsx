import { useRef, useState, type FormEvent } from "react";
import { Plus, Trash2, X } from "lucide-react";
import type { HighlightRule, HighlightSessionOverrides } from "../../types/ui-preferences";
import { findRuleMatches, ruleHighlightRanges } from "../../state/highlight-rules";
import { useDialogFocus } from "../dialog/useDialogFocus";
import {
  copyOverrides,
  MAX_HIGHLIGHT_RULES,
  preferencesError,
  validateRulesDraft,
  type HighlightRulesSaveOutcome,
  type HighlightRulesTarget,
} from "./preferences";
import "../dialog/dialog.css";
import "./HighlightRulesDialog.css";

export interface HighlightRulesDialogProps {
  target: HighlightRulesTarget;
  initial: HighlightSessionOverrides | null;
  globalRules: readonly HighlightRule[];
  loading: boolean;
  readError: string | null;
  onReload: () => void;
  onSave: (
    target: HighlightRulesTarget,
    draft: HighlightSessionOverrides,
  ) => Promise<HighlightRulesSaveOutcome>;
  onClose: () => void;
}

export default function HighlightRulesDialog(props: HighlightRulesDialogProps) {
  const [target] = useState(() => ({ ...props.target }));
  const saving = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const dialog = useDialogFocus<HTMLDivElement>("textarea, input, button", () => {
    if (!saving.current) props.onClose();
  });
  return (
    <div className="dialog__backdrop" role="presentation">
      <div
        ref={dialog}
        tabIndex={-1}
        className="dialog highlight-rules"
        role="dialog"
        aria-modal="true"
        aria-labelledby="highlight-rules-title"
        aria-describedby="highlight-rules-description"
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="highlight-rules-title">
            {target.scope === "global" ? "全局高亮规则" : `此应用高亮规则 · ${target.name}`}
          </h2>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭高亮规则"
            disabled={submitting}
            onClick={() => {
              if (!saving.current) props.onClose();
            }}
          >
            <X size={14} />
          </button>
        </header>
        <p className="dialog__lead" id="highlight-rules-description">
          关键词只改变终端和日志的显示，不代表应用故障，也不会向进程发送内容。
          {target.scope === "global"
            ? "全局规则保存后用于所有应用；每个应用可单独关闭其中的规则。"
            : target.temporary
              ? "临时终端的规则仅本次有效，不写入偏好文件。"
              : `规则按应用标识 ${target.sessionId} 保存，重启后仍可用。`}
        </p>
        {props.loading && (
          <p className="highlight-rules__feedback" role="status">
            正在读取高亮偏好…
          </p>
        )}
        {props.readError && (
          <div className="highlight-rules__read-error">
            <p className="dialog__error" role="alert">
              读取失败：{props.readError} 当前显示的规则尚未确认为磁盘中的最新内容。
            </p>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={props.loading}
              onClick={props.onReload}
            >
              重试读取
            </button>
          </div>
        )}
        {props.initial === null ? (
          <footer className="dialog__foot">
            <button type="button" className="btn btn--secondary btn--sm" onClick={props.onClose}>
              关闭
            </button>
          </footer>
        ) : (
          <HighlightRulesEditor
            {...props}
            target={target}
            initial={props.initial}
            onSavingChange={(value) => {
              saving.current = value;
              setSubmitting(value);
            }}
          />
        )}
      </div>
    </div>
  );
}

interface EditorProps extends Omit<HighlightRulesDialogProps, "initial"> {
  initial: HighlightSessionOverrides;
  onSavingChange: (saving: boolean) => void;
}

export function HighlightRulesEditor({
  target: openedTarget,
  initial,
  globalRules,
  loading,
  readError,
  onSave,
  onClose,
  onSavingChange,
}: EditorProps) {
  const [target] = useState(() => ({ ...openedTarget }));
  const [draft, setDraft] = useState(() => copyOverrides(initial));
  const [sample, setSample] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const temporary = target.scope === "session" && target.temporary;
  const blocked = !temporary && (loading || readError !== null);
  const disabledGlobals = new Set(draft.disabledGlobalRuleIds);
  const previewRules =
    target.scope === "global"
      ? draft.rules
      : [...globalRules.filter((rule) => !disabledGlobals.has(rule.id)), ...draft.rules];
  const result = findRuleMatches(sample, previewRules);
  const ranges = ruleHighlightRanges(sample, result.matches);
  const preview = [];
  let offset = 0;
  for (const range of ranges) {
    preview.push(sample.slice(offset, range.start));
    preview.push(<mark key={range.start}>{sample.slice(range.start, range.end)}</mark>);
    offset = range.end;
  }
  preview.push(sample.slice(offset));

  const changeRule = (id: string, change: Partial<HighlightRule>) => {
    setDraft((previous) => ({
      ...previous,
      rules: previous.rules.map((rule) => (rule.id === id ? { ...rule, ...change } : rule)),
    }));
    setError(null);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current || blocked) return;
    const validation = validateRulesDraft(draft);
    if (validation !== null) {
      setError(validation);
      return;
    }
    pending.current = true;
    setSubmitting(true);
    onSavingChange(true);
    setError(null);
    try {
      const outcome = await onSave(target, copyOverrides(draft));
      if (outcome.ok) onClose();
      else setError(outcome.message);
    } catch (reason) {
      setError(preferencesError(reason, "无法保存规则；草稿仍在。"));
    } finally {
      pending.current = false;
      setSubmitting(false);
      onSavingChange(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <div className="dialog__body highlight-rules__body">
        {target.scope === "session" && (
          <fieldset className="highlight-rules__group" disabled={submitting}>
            <legend>此应用使用的全局规则</legend>
            <p className="dialog__hint">取消勾选只对此应用关闭；全局停用的规则不能在这里启用。</p>
            <div className="highlight-rules__inherited">
              {globalRules.length === 0 && <span className="dialog__hint">暂无全局规则</span>}
              {globalRules.map((rule) => (
                <label className="highlight-rules__check" key={rule.id}>
                  <input
                    type="checkbox"
                    disabled={!rule.enabled}
                    checked={rule.enabled && !disabledGlobals.has(rule.id)}
                    onChange={(event) =>
                      setDraft((previous) => ({
                        ...previous,
                        disabledGlobalRuleIds: event.target.checked
                          ? previous.disabledGlobalRuleIds.filter((id) => id !== rule.id)
                          : [
                              ...previous.disabledGlobalRuleIds.filter((id) => id !== rule.id),
                              rule.id,
                            ],
                      }))
                    }
                  />
                  <span>{rule.text}</span>
                  {!rule.enabled && <small>全局已停用</small>}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <fieldset className="highlight-rules__group" disabled={submitting}>
          <legend>
            {target.scope === "global" ? "全局关键词" : "此应用追加的关键词"} · {draft.rules.length}
            /64
          </legend>
          <div className="highlight-rules__list">
            {draft.rules.length === 0 && (
              <p className="dialog__hint">暂无规则，可添加需要关注的关键词。</p>
            )}
            {draft.rules.map((rule, index) => (
              <div className="highlight-rules__rule" key={rule.id}>
                <label className="dialog__field highlight-rules__text">
                  <span className="dialog__label">
                    关键词 {index + 1}
                    <small>{Array.from(rule.text).length}/256</small>
                  </span>
                  <textarea
                    className="dialog__input dialog__input--mono"
                    rows={1}
                    aria-label={`关键词 ${index + 1}`}
                    value={rule.text}
                    onChange={(event) => changeRule(rule.id, { text: event.target.value })}
                  />
                </label>
                <div className="highlight-rules__options">
                  <label className="highlight-rules__check">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(event) => changeRule(rule.id, { enabled: event.target.checked })}
                    />
                    启用
                  </label>
                  <label className="highlight-rules__check">
                    <input
                      type="checkbox"
                      checked={rule.caseSensitive}
                      onChange={(event) =>
                        changeRule(rule.id, { caseSensitive: event.target.checked })
                      }
                    />
                    区分大小写
                  </label>
                  <select
                    className="dialog__input"
                    aria-label={`关键词 ${index + 1} 高亮范围`}
                    value={rule.emphasis}
                    onChange={(event) =>
                      changeRule(rule.id, {
                        emphasis: event.target.value === "line" ? "line" : "match",
                      })
                    }
                  >
                    <option value="match">仅关键词</option>
                    <option value="line">整行</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    aria-label={`删除关键词 ${index + 1}`}
                    onClick={() => {
                      setDraft((previous) => ({
                        ...previous,
                        rules: previous.rules.filter((item) => item.id !== rule.id),
                      }));
                      setError(null);
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            aria-label="添加关键词"
            disabled={draft.rules.length >= MAX_HIGHLIGHT_RULES}
            onClick={() =>
              setDraft((previous) =>
                previous.rules.length >= MAX_HIGHLIGHT_RULES
                  ? previous
                  : {
                      ...previous,
                      rules: [
                        ...previous.rules,
                        {
                          id: `rule-${crypto.randomUUID()}`,
                          text: "",
                          enabled: true,
                          caseSensitive: false,
                          emphasis: "match",
                        },
                      ],
                    },
              )
            }
          >
            <Plus size={13} />
            添加关键词
          </button>
        </fieldset>
        <section className="highlight-rules__trial" aria-label="实时文本试用">
          <label className="dialog__field">
            <span className="dialog__label">
              实时文本试用 <small>仅在此处预览草稿</small>
            </span>
            <textarea
              className="dialog__input dialog__input--mono"
              rows={3}
              value={sample}
              onChange={(event) => setSample(event.target.value)}
              aria-label="试用文本"
              placeholder="粘贴一段文本，不会发送给进程"
            />
          </label>
          <p className="dialog__hint" role="status">
            {result.matches.length} 处关键词匹配{result.limited ? "（已达预览上限）" : ""} ·
            关键词显示不代表故障
          </p>
          <pre className="highlight-rules__preview" aria-label="高亮预览">
            {sample ? preview : "输入文本查看高亮效果"}
          </pre>
        </section>
        {error && (
          <p className="dialog__error" role="alert">
            {error}
          </p>
        )}
      </div>
      <footer className="dialog__foot">
        <span className="highlight-rules__persistence">
          {temporary ? "仅本次 · 不写入磁盘" : "保存后应用到终端和日志"}
        </span>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={submitting}
          onClick={onClose}
        >
          取消
        </button>
        <button type="submit" className="btn btn--primary btn--sm" disabled={submitting || blocked}>
          {submitting ? "正在应用…" : temporary ? "应用到本次会话" : "保存规则"}
        </button>
      </footer>
    </form>
  );
}
