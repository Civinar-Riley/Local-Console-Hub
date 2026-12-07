import { Fragment, useState } from "react";
import { X } from "lucide-react";
import type { ConfigMaintenance } from "../../app/useConfigMaintenance";
import type { ConfigImportEntry } from "../../types/config-maintenance";
import { useDialogFocus } from "../dialog/useDialogFocus";
import "../dialog/dialog.css";
import "./ConfigMaintenanceDialog.css";

const kinds = {
  add: "新增",
  replace: "覆盖",
  unchanged: "无变化",
  invalid: "需要修正",
  conflict: "标识冲突",
};
const actions = {
  added: "已新增",
  updated: "已更新",
  removed: "已移除",
  unchanged: "无变化",
  deferred: "暂未生效",
  skipped: "已跳过",
  invalid: "未应用",
};

export default function ConfigMaintenanceDialog({
  maintenance,
  onClose,
}: {
  maintenance: ConfigMaintenance;
  onClose: () => void;
}) {
  const { controller, busy, preview, result } = maintenance;
  const [exportPreferences, setExportPreferences] = useState(false);
  const [exportEnvironment, setExportEnvironment] = useState(false);
  const dialog = useDialogFocus<HTMLDivElement>("button, textarea, input", () => {
    if (!controller.getSnapshot().busy) onClose();
  });
  return (
    <div className="dialog__backdrop" role="presentation">
      <div
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="config-maintenance-title"
        className="dialog config-maintenance"
      >
        <header className="dialog__head">
          <h2 id="config-maintenance-title" className="dialog__title">
            配置备份与导入
          </h2>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭配置窗口"
            disabled={busy}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>
        <p className="dialog__lead">
          备份启动配置，或预览并合并选中的条目。重新加载不会重启正在运行的应用。
        </p>
        <div className="dialog__body config-maintenance__body">
          <section className="config-maintenance__section" aria-label="备份与重新加载">
            <div className="config-maintenance__toolbar">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={busy}
                onClick={() => {
                  void controller.export(exportPreferences, exportEnvironment);
                }}
              >
                导出配置
              </button>
              <label className="config-maintenance__check">
                <input
                  type="checkbox"
                  checked={exportPreferences}
                  disabled={busy}
                  onChange={(event) => setExportPreferences(event.target.checked)}
                />
                附带高亮规则与场景分组
              </label>
              <label className="config-maintenance__check">
                <input
                  type="checkbox"
                  checked={exportEnvironment}
                  disabled={busy}
                  onChange={(event) => setExportEnvironment(event.target.checked)}
                />
                包含环境变量值
              </label>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={busy}
                onClick={() => {
                  void controller.reload();
                }}
              >
                重新加载
              </button>
            </div>
            <p className="dialog__hint">
              默认导出去掉环境变量；勾选后会包含填写的值，请确认保存位置。 附带规则与分组时保存为
              JSON。运行中的修改或删除需停止后再次重新加载。
            </p>
          </section>
          <section className="config-maintenance__section" aria-label="导入配置">
            <div className="config-maintenance__toolbar">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={busy}
                onClick={() => {
                  void controller.read();
                }}
              >
                选择导入文件
              </button>
              {maintenance.path && (
                <span className="config-maintenance__path" title={maintenance.path}>
                  {maintenance.path}
                </span>
              )}
            </div>
            <label className="dialog__field">
              <span className="dialog__label">导入内容</span>
              <textarea
                className="dialog__input config-maintenance__source"
                rows={7}
                value={maintenance.content}
                disabled={busy}
                onChange={(event) => controller.edit(event.target.value)}
                spellCheck={false}
                aria-describedby="config-import-help"
              />
            </label>
            <p id="config-import-help" className="dialog__hint">
              可粘贴 YAML 或 JSON 备份，并修正路径、名称或 ID 后重新预览。Windows
              路径建议用单引号；未选条目不会导入。
            </p>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || maintenance.content.trim() === ""}
              onClick={() => {
                void controller.preview();
              }}
            >
              预览导入
            </button>
          </section>
          {preview && (
            <section className="config-maintenance__section" aria-label="导入预览">
              {preview.errors.map((error, index) => (
                <p key={index} className="dialog__error">
                  {error}
                </p>
              ))}
              <ul className="config-maintenance__entries">
                {preview.entries.map((entry) => (
                  <ImportEntry
                    key={entry.index}
                    entry={entry}
                    selected={maintenance.selectedIndices.includes(entry.index)}
                    disabled={busy || preview.errors.length > 0}
                    onSelect={(value) => controller.select(entry.index, value)}
                  />
                ))}
              </ul>
              {preview.uiPreferences && (
                <label className="config-maintenance__check">
                  <input
                    type="checkbox"
                    checked={maintenance.includePreferences}
                    disabled={busy}
                    onChange={(event) => controller.includePreferences(event.target.checked)}
                  />
                  导入高亮规则和场景分组：替换全局规则及所选应用的规则、归组，保留其他应用的规则和归组；旧备份未包含分组时保留本地分组
                </label>
              )}
              <p className="dialog__hint">
                同 ID 覆盖与同名并存需主动勾选；无效或冲突项可先跳过。导入不会删除未列出的本地配置。
              </p>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={
                  busy ||
                  preview.errors.length > 0 ||
                  (maintenance.selectedIndices.length === 0 && !maintenance.includePreferences)
                }
                onClick={() => {
                  void controller.apply();
                }}
              >
                导入所选（{maintenance.selectedIndices.length}）
              </button>
            </section>
          )}
          {maintenance.error && (
            <p className="dialog__error" role="alert">
              {maintenance.error}
            </p>
          )}
          {maintenance.message && (
            <p className="config-maintenance__feedback" role="status">
              {maintenance.message}
            </p>
          )}
          {result && (
            <section aria-label="配置操作结果" className="config-maintenance__section">
              <ul className="config-maintenance__entries">
                {result.changes
                  .filter((change) => change.action !== "unchanged")
                  .map((change, index) => (
                    <li key={`${change.sessionId}-${index}`}>
                      <p>
                        <strong>{change.name || change.sessionId}</strong> ·{" "}
                        {actions[change.action]}
                      </p>
                      <p className="dialog__hint">{change.message}</p>
                    </li>
                  ))}
              </ul>
              {result.changes.every((change) => change.action === "unchanged") && (
                <p className="dialog__hint">没有需要应用的配置变更。</p>
              )}
              {result.report.errors.map((error, index) => (
                <p className="dialog__error" key={index}>
                  {error.sessionId ?? `第 ${error.index} 项`}：{error.message}
                </p>
              ))}
            </section>
          )}
        </div>
        <footer className="dialog__foot">
          <span className="config-maintenance__feedback">
            {busy ? "正在处理…" : "仅修改启动配置，不删除应用文件或日志"}
          </span>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy}
            onClick={onClose}
          >
            关闭
          </button>
        </footer>
      </div>
    </div>
  );
}

function ImportEntry({
  entry,
  selected,
  disabled,
  onSelect,
}: {
  entry: ConfigImportEntry;
  selected: boolean;
  disabled: boolean;
  onSelect(value: boolean): void;
}) {
  const blocked = entry.kind === "invalid" || entry.kind === "conflict";
  const choice =
    entry.kind === "replace"
      ? "确认覆盖"
      : entry.kind === "add" && entry.requiresConfirmation
        ? "确认同名并存"
        : "选择";
  return (
    <li>
      <label className="config-maintenance__check">
        <input
          type="checkbox"
          checked={selected}
          disabled={disabled || blocked}
          onChange={(event) => onSelect(event.target.checked)}
        />
        {choice} · {entry.name ?? `第 ${entry.index} 项`} <code>{entry.id}</code>
        <span>{kinds[entry.kind]}</span>
      </label>
      {entry.messages.map((message, index) => (
        <p className={blocked ? "dialog__error" : "dialog__hint"} key={index}>
          {message}
        </p>
      ))}
      {entry.changedFields.length > 0 && (
        <p className="dialog__hint">变更字段：{entry.changedFields.join("、")}</p>
      )}
      {entry.incoming && (
        <dl className="config-maintenance__values">
          {entry.current && (
            <>
              <dt>当前</dt>
              <dd>
                {entry.current.name} · {entry.current.cwd ?? "未指定目录"} ·{" "}
                {entry.current.command ?? entry.current.shell}
              </dd>
            </>
          )}
          <dt>导入</dt>
          <dd>
            {entry.incoming.name} · {entry.incoming.cwd ?? "未指定目录"} ·{" "}
            {entry.incoming.command ?? entry.incoming.shell}
          </dd>
          {entry.current &&
            entry.changedFields.map((field) => {
              const current = fieldValue(entry.current, field);
              const incoming = fieldValue(entry.incoming, field);
              return (
                <Fragment key={field}>
                  <dt>{fieldLabels[field] ?? field}</dt>
                  <dd>
                    {current} → {incoming}
                  </dd>
                </Fragment>
              );
            })}
        </dl>
      )}
    </li>
  );
}

const fieldLabels: Record<string, string> = {
  name: "名称",
  sessionType: "类型",
  cwd: "工作目录",
  command: "启动命令",
  url: "网页地址",
  port: "端口",
  purpose: "用途",
  closeImpact: "关闭影响",
  shell: "终端程序",
  initialCommand: "初始命令",
  display: "展示方式",
  lifecycle: "生命周期",
  launch: "启动行为与实际服务",
  logging: "日志策略",
  env: "环境变量",
  retry: "自动重试",
};
function fieldValue(config: ConfigImportEntry["current"], field: string): string {
  if (!config || !(field in config)) return "未配置";
  const value = config[field as keyof typeof config];
  if (value === undefined || value === null) return "未配置";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
