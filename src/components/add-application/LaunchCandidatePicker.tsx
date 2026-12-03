import type { DirectoryScan, LaunchCandidate } from "../../types/discovery";
import {
  CANDIDATE_BEHAVIORS,
  candidateReason,
  candidateRecommended,
  type CandidateGoal,
} from "./candidate-guidance";
import "./candidate-guidance.css";

interface LaunchCandidatePickerProps {
  scan: DirectoryScan;
  goal: CandidateGoal;
  selectedPath: string | null;
  onGoalChange: (goal: CandidateGoal) => void;
  onSelect: (path: string) => void;
  onApply: () => void;
  disabled?: boolean;
}

const GROUPS = [
  { key: "launch", label: "启动入口与用途待确认项" },
  { key: "log_viewer", label: "含日志查看（查看器不代表服务）" },
  { key: "maintenance", label: "维护操作（非日常启动）" },
] as const;

function group(candidate: LaunchCandidate) {
  if (candidate.analysis.categories.includes("maintenance")) return "maintenance";
  return candidate.analysis.categories.includes("log_viewer") ? "log_viewer" : "launch";
}

function Explanation({
  label,
  values,
  fallback,
}: {
  label: string;
  values: string[];
  fallback: string;
}) {
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {values.length === 0 ? (
          fallback
        ) : (
          <ul>
            {values.map((value, index) => (
              <li key={index}>{value}</li>
            ))}
          </ul>
        )}
      </dd>
    </>
  );
}

export default function LaunchCandidatePicker({
  scan,
  goal,
  selectedPath,
  onGoalChange,
  onSelect,
  onApply,
  disabled = false,
}: LaunchCandidatePickerProps) {
  const selected = scan.candidates.find((candidate) => candidate.path === selectedPath);
  const recommended = scan.candidates.filter((candidate) => candidateRecommended(candidate, goal));
  return (
    <section className="dialog__discovery candidate-guidance" aria-label="启动入口说明与选择">
      <span className="dialog__hint candidate-guidance__path">候选所在目录：{scan.cwd}</span>
      {scan.candidates.length === 0 ? (
        <p className="dialog__hint">未找到可确认的启动文件，可使用“选择文件”或手动填写。</p>
      ) : (
        <>
          <label className="dialog__field">
            <span className="dialog__label">希望如何运行</span>
            <select
              className="dialog__input"
              aria-label="候选推荐目标"
              value={goal}
              disabled={disabled}
              onChange={(event) => onGoalChange(event.target.value as CandidateGoal)}
            >
              <option value="managed">交给 Hub 管理启停，并在 Hub 查看输出</option>
              <option value="window">保留应用原有独立窗口或后台方式</option>
            </select>
          </label>
          <p className="dialog__hint" role="status">
            {recommended.length === 0
              ? "没有可默认推荐的入口。请查看用途、依据和限制，或继续手动填写。"
              : `有 ${recommended.length} 个入口符合此目标；可以有多个合适选项，请比较后选择。`}{" "}
            选择候选只看预览，点击“使用此建议”才填入表单。
          </p>
          {GROUPS.map(({ key, label }) => {
            const candidates = scan.candidates.filter((candidate) => group(candidate) === key);
            if (candidates.length === 0) return null;
            return (
              <fieldset className="candidate-guidance__group" key={key} disabled={disabled}>
                <legend className="dialog__label">{label}</legend>
                {candidates.map((candidate) => (
                  <div className="candidate-guidance__entry" key={candidate.path}>
                    <label className="candidate-guidance__select">
                      <input
                        type="radio"
                        name="launch-candidate"
                        value={candidate.path}
                        checked={candidate.path === selectedPath}
                        onChange={() => onSelect(candidate.path)}
                      />
                      <span className="dialog__label candidate-guidance__path">
                        {candidate.path.split(/[\\/]/).at(-1)}
                        {candidateRecommended(candidate, goal) ? " · 符合当前目标" : ""}
                      </span>
                    </label>
                    <p className="candidate-guidance__summary">{candidate.analysis.summary}</p>
                    <span className="dialog__hint candidate-guidance__path">{candidate.path}</span>
                    <ul className="candidate-guidance__behaviors dialog__hint">
                      {candidate.analysis.categories.map((category) => (
                        <li key={category}>{CANDIDATE_BEHAVIORS[category]}</li>
                      ))}
                    </ul>
                    <p className="dialog__hint">
                      当前目标的理由：{candidateReason(candidate, goal)}
                    </p>
                    <details open={candidate.path === selectedPath}>
                      <summary className="dialog__hint">识别依据、适用条件与限制</summary>
                      <dl className="candidate-guidance__facts dialog__hint">
                        <Explanation
                          label="依据"
                          values={candidate.analysis.evidence}
                          fallback="尚无足够的内容依据；文件名不能单独证明用途。"
                        />
                        <Explanation
                          label="条件 / 待确认"
                          values={candidate.analysis.conditions}
                          fallback="静态分析未列出额外条件；本机依赖尚未运行验证。"
                        />
                        <Explanation
                          label="限制"
                          values={candidate.analysis.limitations}
                          fallback="仅静态识别，尚未验证实际服务状态和日志位置。"
                        />
                      </dl>
                    </details>
                  </div>
                ))}
              </fieldset>
            );
          })}
          {selected && (
            <section className="candidate-guidance__preview" aria-label="候选配置预览">
              <span className="dialog__label">候选配置预览</span>
              <dl className="candidate-guidance__facts dialog__hint">
                <dt>启动命令</dt>
                <dd className="candidate-guidance__path">{selected.command}</dd>
                <dt>工作目录</dt>
                <dd className="candidate-guidance__path">{selected.cwd}</dd>
                <dt>运行方式</dt>
                <dd>
                  {goal === "managed"
                    ? "Hub 内显示；管理本次启动的进程，捕获可提供的输出。"
                    : "独立窗口；默认由应用自己管理，Hub 不捕获其控制台。"}
                  这是当前目标的配置预览，实际行为以识别依据为准。
                </dd>
                <dt>健康检查</dt>
                <dd>
                  {selected.port === null
                    ? "未识别到明确端口；可在表单手动填写。"
                    : `端口 ${selected.port}；尚未探测，端口可用不等于服务归属已确认。`}
                </dd>
                <dt>日志来源</dt>
                <dd>
                  {goal === "managed"
                    ? "默认使用 Hub 捕获的输出；应用自有日志需在表单关联。"
                    : "不捕获独立窗口输出；可在表单关联应用自有日志。"}
                </dd>
              </dl>
              {selected.analysis.categories.includes("background") && (
                <p className="dialog__hint">
                  后台入口退出后，当前版本不能据此接续实际服务的启停；请核对日志来源，不将静态识别当作已接管服务。
                </p>
              )}
              <p className="dialog__hint">
                使用时只填未手动改过的字段；命令、目录、显示方式、生命周期和日志设置以保存前表单为准。原脚本及参数会保留，不在这里执行。
              </p>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={disabled}
                onClick={onApply}
              >
                使用此建议
              </button>
            </section>
          )}
        </>
      )}
      {scan.warnings.map((warning, index) => (
        <span key={index} className="dialog__hint">
          {warning}
        </span>
      ))}
    </section>
  );
}
