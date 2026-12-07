import { useMemo, useState } from "react";
import { Clipboard, Eye } from "lucide-react";
import { copyTextToClipboard } from "../../app/clipboard";
import { diagnosticSummary } from "../../state/diagnostic-summary";
import type { SessionView } from "../../state/session-view";
import type { ResourceView } from "../../state/resources";
import "./DiagnosticSummary.css";

export interface DiagnosticSummaryProps {
  session: SessionView;
  appVersion?: string | null;
  /** Only an existing resource read; this component never asks for a new one. */
  resources?: ResourceView;
  onNotice?: (message: string) => void;
}

export default function DiagnosticSummary({
  session,
  appVersion,
  resources,
  onNotice,
}: DiagnosticSummaryProps) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const summary = useMemo(
    () => diagnosticSummary(session, appVersion, resources),
    [session, appVersion, resources],
  );

  const copy = () => {
    copyTextToClipboard(summary, "诊断摘要", (message) => {
      setCopyNotice(message);
      onNotice?.(message);
    });
  };

  return (
    <section className="diagnostic-summary" aria-label="诊断摘要">
      <div className="diagnostic-summary__heading">
        <div>
          <p className="details-panel__eyebrow">诊断摘要</p>
          <p className="diagnostic-summary__hint">
            只整理当前已知状态，不包含命令、环境变量或日志正文。
          </p>
        </div>
        <div className="diagnostic-summary__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-expanded={previewOpen}
            onClick={() => setPreviewOpen((open) => !open)}
          >
            <Eye size={14} aria-hidden="true" />
            {previewOpen ? "收起预览" : "预览"}
          </button>
          <button type="button" className="btn btn--secondary btn--sm" onClick={copy}>
            <Clipboard size={14} aria-hidden="true" />
            复制摘要
          </button>
        </div>
      </div>
      {previewOpen && (
        <pre className="diagnostic-summary__preview" aria-label="诊断摘要预览">
          {summary}
        </pre>
      )}
      <span className="diagnostic-summary__status" role="status" aria-live="polite">
        {copyNotice}
      </span>
    </section>
  );
}
