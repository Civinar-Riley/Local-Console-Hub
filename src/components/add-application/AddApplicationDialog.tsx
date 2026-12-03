import { useEffect, useRef, useState } from "react";
import { FolderOpen, FileSearch, X } from "lucide-react";
import {
  applicationUrl,
  isDirectoryScan,
  selectedProgram,
  type DirectoryScan,
  type LaunchCandidate,
  type PathKind,
} from "../../types/discovery";
import type {
  DisplayAdviceDto,
  DisplayModeValue,
  EffectiveLoggingDto,
  FormErrorDto,
  FormSaveOutcome,
  NewApplicationFormDto,
  SessionConfigDto,
} from "../../types/config";
import { useDialogFocus } from "../dialog/useDialogFocus";
import LaunchCandidatePicker from "./LaunchCandidatePicker";
import { candidatePatch, candidateReason, type CandidateGoal } from "./candidate-guidance";
import "../dialog/dialog.css";

/**
 * How long the form waits after a keystroke before asking the backend about the
 * launch method (#66).
 *
 * The answer is a filesystem lookup (which executable the command resolves to,
 * and which subsystem it records), so asking per keystroke would be one IPC
 * round trip per character for an answer that only changes when the command
 * settles.
 */
const RECOMMEND_DEBOUNCE_MS = 250;

export interface AddApplicationDialogProps {
  /**
   * Save the form. The dialog stays open while this is in flight and reports
   * what came back — including a refusal, which is why it never assumes the
   * save succeeded (spec #59 decision 15: 只在持久保存确认后反馈成功).
   */
  onSubmit: (form: NewApplicationFormDto) => Promise<FormSaveOutcome>;
  /**
   * Ask what the Hub can confirm about a launch method's display mode (#66).
   *
   * Injected like every other backend call in this component, so the dialog
   * stays renderable — and testable — with no backend at all. Absent means the
   * form offers both modes without a recommendation.
   */
  onRecommendDisplay?: (command: string, cwd: string) => Promise<DisplayAdviceDto | null>;
  onPickPath?: (kind: PathKind, cwd: string) => Promise<string | null>;
  onScanDirectory?: (cwd: string) => Promise<DirectoryScan>;
  /**
   * The application being edited, or absent when this form adds one.
   *
   * One component for both entries: an edit is this form opened on what the
   * file already holds, so the two cannot validate, recommend a display mode,
   * or write the same fields differently.
   */
  initial?: SessionConfigDto;
  onClose: () => void;
}

/**
 * The config-layer field names this form has an input for.
 *
 * The backend's refusals name the *config* field (`close_impact`, not
 * `closeImpact`), which is what lets the two sides share one vocabulary
 * without the form re-mapping anything.
 */
const RENDERED_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "cwd",
  "command",
  "port",
  "url",
  "purpose",
  "close_impact",
  "lifecycle",
  "logging.path",
  "logging.source",
]);

/**
 * Where a refusal belongs, or `null` for "in the banner".
 *
 * A refusal is shown beside its input only when that input is on screen:
 * `logging.path` exists only for the external policy, and a field this form
 * does not render — a future one, or one the config layer adds — has nowhere
 * to go. Both fall through to the banner rather than disappearing, which is
 * the failure mode worth designing out (story 31: 保存失败有明确反馈).
 */
export function errorPlacement(error: FormErrorDto | null, policy: string): string | null {
  const field = error?.field;
  if (field === undefined || !RENDERED_FIELDS.has(field)) return null;
  if (field === "logging.path" && policy !== "external") return null;
  return field;
}

/**
 * The logging policies a display mode can be given (#66).
 *
 * A standalone-window application keeps its own console, so the config layer
 * refuses `source: captured` for it (spec #59 decision 16) — and offering a
 * policy the save would reject is the "按下去不工作" option decision 8 rules
 * out. What remains is the two that mean something for such an entry: record
 * nothing, or link the log the application writes itself.
 */
export function logPoliciesFor(
  display: DisplayModeValue,
): ReadonlyArray<{ value: string; label: string; hint: string }> {
  if (display === "internal") return LOG_POLICIES;
  return LOG_POLICIES.filter(
    (option) => option.value === "" || option.value === "off" || option.value === "external",
  ).map((option) =>
    // The unspecified policy's label names the default it falls back to, and
    // that default is the *other* one for this mode: a standalone entry
    // captures nothing (spec #59 decision 16), so leaving the box alone must
    // not read as "出错时记录".
    option.value === ""
      ? {
          ...option,
          label: "未指定（独立窗口：不捕获输出）",
          hint: "不写 `logging:` 块：应用自己的控制台不经过 Hub",
        }
      : option,
  );
}

/**
 * The logging policies the form offers.
 *
 * Each one is a combination the config layer already accepts, stated in its
 * own vocabulary (`docs/LOGGING.md` §3) — the dialog does not invent a policy,
 * it picks between the ones the file format has. The empty value is "not
 * specified", which is what lets the config layer's defaults apply.
 */
const LOG_POLICIES: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: "", label: "未指定（服务默认：出错时记录）", hint: "不写 `logging:` 块，沿用默认" },
  { value: "off", label: "关闭", hint: "只保留内存滚动缓冲，不落盘" },
  { value: "on_error", label: "出错时记录", hint: "运行失败时写一份 Hub 日志" },
  { value: "always", label: "始终记录", hint: "运行期间持续写入 Hub 日志" },
  { value: "manual", label: "仅手动记录", hint: "只有手动保存时才写日志" },
  { value: "external", label: "关联应用自有日志", hint: "Hub 只指向应用自己写的日志文件" },
];

/**
 * The two display modes the form offers (#66).
 *
 * Both are real: "Hub 内显示" hosts the command on a console the Hub owns, and
 * "独立窗口" keeps the application's own window and console. Neither is a
 * placeholder for the other, which is the difference between this control and
 * the sentence that stood here before the mode existed (spec #59 decision 8).
 */
const DISPLAY_OPTIONS: ReadonlyArray<{ value: DisplayModeValue; label: string }> = [
  { value: "internal", label: "Hub 内显示" },
  { value: "window", label: "独立窗口" },
];

/**
 * What the form says under the display choice.
 *
 * Two things, in this order: what the *choice* means, and — when the backend
 * could confirm something about this command — what it confirmed and why. The
 * recommendation sentence is the backend's own, because the fact it names (which
 * subsystem the executable records) is not something this component knows.
 */
export function displayHint(display: DisplayModeValue, advice: DisplayAdviceDto | null): string {
  const meaning =
    display === "window"
      ? "启动后在应用自己的窗口里运行，Hub 不重复内嵌它的控制台。"
      : "在 Hub 窗口里用终端显示它的输出。";
  if (advice === null) return meaning;
  // The reason is the backend's own sentence: it names what it looked at, which
  // is what makes the recommendation checkable rather than a claim (spec #59
  // decision 9).
  return `${meaning}${advice.recommended === display ? "Hub 推荐这一项：" : ""}${advice.reason}`;
}

/** The logging block for a chosen policy, or `undefined` for "not specified". */
export function loggingFor(
  policy: string,
  path: string,
): NewApplicationFormDto["logging"] | undefined {
  switch (policy) {
    case "off":
      return { mode: "off", source: "none" };
    case "on_error":
      return { mode: "on_error", source: "captured" };
    case "always":
      return { mode: "always", source: "captured" };
    case "manual":
      return { mode: "manual", source: "captured" };
    case "external":
      return { mode: "always", source: "external", path: path.trim() };
    default:
      return undefined;
  }
}

/**
 * The logging policy a display mode can carry, given the one in hand.
 *
 * A policy that captures Hub-side output cannot survive a switch to a mode
 * with no Hub console: the config layer refuses that combination, so the form
 * must not be left holding it (spec #59 decision 8 — an option that would be
 * rejected is not an option). Switching back to `internal` keeps whatever is
 * selected, because every policy is legal there.
 */
export function legalPolicyFor(mode: DisplayModeValue, policy: string): string {
  const legal = logPoliciesFor(mode);
  return legal.some((option) => option.value === policy) ? policy : legal[0].value;
}

/**
 * A stored URL split back into the form's two inputs.
 *
 * The form keeps the protocol in a select and the address in a text box, while
 * the config layer stores the normalized URL. An entry without a URL opens on
 * `http://` and an empty address, which is the same state a fresh add starts
 * in.
 */
export function urlParts(url: string | undefined): { protocol: string; address: string } {
  const value = url?.trim() ?? "";
  const match = value.match(/^(https?:\/\/)(.*)$/i);
  return match
    ? { protocol: match[1].toLowerCase(), address: match[2] }
    : { protocol: "http://", address: value };
}

/**
 * The policy select's value for an entry's effective logging.
 *
 * The block on the snapshot is *effective* — `auto` is already resolved — so
 * every value maps back to the one policy that produces it. `external` wins
 * over `mode`, because the form's external option is the one that carries a
 * path and is the only way an entry can have one.
 */
export function policyForLogging(logging: EffectiveLoggingDto): string {
  if (logging.source === "external") return "external";
  if (logging.mode === "off") return "off";
  if (logging.mode === "manual") return "manual";
  return logging.mode === "always" ? "always" : "on_error";
}

/**
 * The "添加应用" form (#64, spec #59 decision 7).
 *
 * The secondary entry, deliberately apart from "新建 PowerShell": that one
 * creates a terminal immediately and asks nothing, this one saves a launch
 * configuration the Hub will list and reuse. Name, working directory and
 * command are required; purpose, close impact, port, web address and the log
 * policy are optional, and a blank optional box is left out of the file rather
 * than written as an empty value.
 *
 * ## The two dimensions this form also asks about
 *
 * 展示方式 and 生命周期归属 (#66) are separate settings, and the form says so:
 * where the application is displayed, and — only for an entry that keeps its own
 * window — whether the Hub ends it along with everything else. The display
 * choice starts on what the Hub could *confirm* about the launch method
 * (spec #59 decision 9), and stays wherever the user puts it.
 *
 * ## Adding and editing are the same form
 *
 * `initial` turns the entry into an edit: the same fields open on what the
 * config file holds, and the answer carries the edit back to the backend under
 * the id the session already has. The saved display choice and the fields
 * already filled count as the user's decisions, so the discovery scan and the
 * display recommendation do not overwrite them — the user can still replace a
 * value explicitly.
 */
export default function AddApplicationDialog({
  onSubmit,
  onRecommendDisplay,
  onPickPath,
  onScanDirectory,
  initial,
  onClose,
}: AddApplicationDialogProps) {
  const editing = initial !== undefined;
  const initialUrl = urlParts(initial?.url);
  const [name, setName] = useState(initial?.name ?? "");
  const [cwd, setCwd] = useState(initial?.cwd ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [purpose, setPurpose] = useState(initial?.purpose ?? "");
  const [closeImpact, setCloseImpact] = useState(initial?.closeImpact ?? "");
  const [port, setPort] = useState(initial?.port === undefined ? "" : String(initial.port));
  const [url, setUrl] = useState(initialUrl.address);
  const [protocol, setProtocol] = useState(initialUrl.protocol);
  const [scan, setScan] = useState<DirectoryScan | null>(null);
  const [goal, setGoal] = useState<CandidateGoal>("managed");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [candidateNotice, setCandidateNotice] = useState<string | null>(null);
  const [candidateAdvice, setCandidateAdvice] = useState<{
    command: string;
    cwd: string;
    reason: string;
  } | null>(null);
  const guided = useRef(false);
  const launch = useRef({ command, cwd });
  const adviceGeneration = useRef(0);
  const [picking, setPicking] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  /**
   * Fields the user (or the file being edited) has already decided.
   *
   * Discovery may fill a field it has not been told about, never one that is
   * already set: an edit opens on the saved values, and scanning the directory
   * again must not replace them with a guess.
   */
  const dirty = useRef(
    new Set<string>(
      editing
        ? ["name", "command", "cwd", "port", "url", "log", "policy", "display", "lifecycle"]
        : [],
    ),
  );
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current += 1;
      adviceGeneration.current += 1;
    },
    [],
  );
  const [policy, setPolicy] = useState(
    initial === undefined ? LOG_POLICIES[0].value : policyForLogging(initial.logging),
  );
  const [logPath, setLogPath] = useState(
    initial?.logging.source === "external" ? (initial.logging.externalPath ?? "") : "",
  );
  const [display, setDisplay] = useState<DisplayModeValue>(initial?.display ?? "internal");
  const [manageLifecycle, setManageLifecycle] = useState(
    initial?.display === "window" && initial.lifecycle === "managed",
  );
  const [advice, setAdvice] = useState<DisplayAdviceDto | null>(null);
  /**
   * The command the current advice is about.
   *
   * Advice is derived from a command, so it has to travel with the one it was
   * asked about: while the user is editing, the previous answer is about a
   * launch method that is no longer on screen, and showing it would attribute
   * one command's console to another.
   */
  const [advisedFor, setAdvisedFor] = useState<{ command: string; cwd: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<FormErrorDto | null>(null);
  const dialog = useDialogFocus<HTMLFormElement>("input", () => {
    if (!submitting) onClose();
  });

  useEffect(() => {
    if (!dirty.current.has("url")) {
      const number = Number(port);
      setUrl(
        Number.isInteger(number) && number > 0 && number <= 65535 ? `127.0.0.1:${number}` : "",
      );
    }
  }, [port]);

  /** Invalidate replies immediately, including those arriving before React renders. */
  const editLaunch = (field: "command" | "cwd", value: string) => {
    dirty.current.add(field);
    request.current += 1;
    adviceGeneration.current += 1;
    launch.current = { ...launch.current, [field]: value };
    setPicking(false);
    setAdvice(null);
    setAdvisedFor(null);
    setCandidateAdvice(null);
    if (field === "command") setCommand(value);
    else setCwd(value);
  };

  const applyCandidate = (candidate: LaunchCandidate) => {
    const patch = candidatePatch(
      candidate,
      goal,
      {
        command,
        cwd,
        port,
        display,
        policy,
        manageLifecycle,
      },
      dirty.current,
    );
    request.current += 1;
    adviceGeneration.current += 1;
    guided.current = true;
    const nextCommand = patch.command ?? command;
    const nextCwd = patch.cwd ?? cwd;
    launch.current = { command: nextCommand, cwd: nextCwd };
    setCommand(nextCommand);
    setCwd(nextCwd);
    if (patch.port !== undefined) setPort(patch.port);
    if (patch.display !== undefined) setDisplay(patch.display);
    if (patch.policy !== undefined) setPolicy(patch.policy);
    if (patch.manageLifecycle !== undefined) setManageLifecycle(patch.manageLifecycle);
    if (!dirty.current.has("name") && scan) setName(scan.name);
    const matches =
      nextCommand.trim() === candidate.command.trim() && nextCwd.trim() === candidate.cwd.trim();
    if (matches && !dirty.current.has("log") && scan?.logs.length === 1) setLogPath(scan.logs[0]);
    setAdvice(null);
    setAdvisedFor(null);
    setCandidateAdvice(
      matches
        ? {
            command: nextCommand.trim(),
            cwd: nextCwd.trim(),
            reason: candidateReason(candidate, goal),
          }
        : null,
    );
    setCandidateNotice(
      "已将未手动修改的建议填入表单。手动值均已保留；请核对命令、目录、端口、显示、生命周期和日志来源后保存。保存不会启动应用，成功后可在会话页点击“启动”。",
    );
  };

  const discover = async (directory: string, generation: number) => {
    if (onScanDirectory === undefined) return;
    const basis = { ...launch.current };
    const result = await onScanDirectory(directory);
    if (
      generation !== request.current ||
      basis.command !== launch.current.command ||
      basis.cwd !== launch.current.cwd
    )
      return;
    if (!isDirectoryScan(result))
      throw new Error("目录扫描结果缺少有效的用途分析，请继续手动填写或重新扫描。");
    setScan(result);
  };

  const choosePath = async (kind: PathKind) => {
    if (!onPickPath || picking) return;
    const generation = ++request.current;
    const previouslyGuided = guided.current;
    adviceGeneration.current += 1;
    if (kind !== "log") guided.current = true;
    setAdvice(null);
    setAdvisedFor(null);
    setPicking(true);
    setScanError(null);
    try {
      const path = await onPickPath(kind, cwd);
      if (generation !== request.current) return;
      if (path === null) {
        guided.current = previouslyGuided;
        return;
      }
      if (kind === "log") {
        setLogPath(path);
        dirty.current.add("log");
      } else {
        setSelectedPath(null);
        setCandidateNotice(null);
        setCandidateAdvice(null);
        if (kind === "program") {
          const candidate = selectedProgram(path);
          setScan({
            name:
              path
                .split(/[\\/]/)
                .at(-1)
                ?.replace(/\.[^.]+$/, "") ?? "",
            cwd: candidate.cwd,
            candidates: [candidate],
            logs: [],
            warnings: [],
          });
        } else {
          if (!dirty.current.has("cwd")) {
            launch.current = { ...launch.current, cwd: path };
            setCwd(path);
          }
          setScan(null);
          await discover(path, generation);
        }
      }
    } catch (error) {
      if (generation === request.current) {
        guided.current = previouslyGuided;
        setScanError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (generation === request.current) setPicking(false);
    }
  };

  /**
   * Ask about the launch method as the user writes it (#66).
   *
   * The question is about the *command*, and it is asked of the backend because
   * the answer is a fact about a file on this machine — which executable the
   * command resolves to, and whether that executable or the batch host around it
   * gets a console of its own. The name typed above is never part of the
   * question (spec #59 decision 9).
   *
   * The recommendation moves the choice until the user moves it themselves: an
   * entry starts on what the Hub could confirm, and stays wherever the user puts
   * it (story 39).
   */
  useEffect(() => {
    if (onRecommendDisplay === undefined || picking || scan !== null) return;
    const settled = command.trim();
    const directory = cwd.trim();
    if (settled === "") return;
    const generation = ++adviceGeneration.current;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void onRecommendDisplay(settled, directory)
        .then((next) => {
          if (
            cancelled ||
            generation !== adviceGeneration.current ||
            settled !== launch.current.command.trim() ||
            directory !== launch.current.cwd.trim()
          )
            return;
          setAdvice(next);
          setAdvisedFor({ command: settled, cwd: directory });
          // Candidate analysis takes precedence over the old console/subsystem
          // advice. Manual logging/lifecycle decisions must also survive advice.
          if (
            next?.recommended !== undefined &&
            !guided.current &&
            !dirty.current.has("display") &&
            !dirty.current.has("policy") &&
            !dirty.current.has("lifecycle")
          ) {
            setDisplay(next.recommended);
            setPolicy((current) => legalPolicyFor(next.recommended!, current));
          }
        })
        .catch(() => {
          if (!cancelled && generation === adviceGeneration.current) {
            setAdvice(null);
            setAdvisedFor(null);
          }
        });
    }, RECOMMEND_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [command, cwd, picking, scan, onRecommendDisplay]);

  /** Change the display mode, and keep the logging policy legal for it. */
  const chooseDisplay = (mode: DisplayModeValue) => {
    dirty.current.add("display");
    setDisplay(mode);
    setPolicy((current) => legalPolicyFor(mode, current));
    if (mode === "internal") setManageLifecycle(false);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || picking) return;

    const form: NewApplicationFormDto = {
      name: name.trim(),
      cwd: cwd.trim(),
      command: command.trim(),
    };
    const optional = [
      ["purpose", purpose],
      ["closeImpact", closeImpact],
    ] as const;
    for (const [key, value] of optional) {
      const trimmed = value.trim();
      if (trimmed !== "") form[key] = trimmed;
    }
    const fullUrl = applicationUrl(protocol, url);
    if (fullUrl !== undefined) form.url = fullUrl;
    if (port.trim() !== "") {
      const value = Number(port.trim());
      // Checked here rather than sent: the wire type is a 16-bit integer, so a
      // typo would come back as a deserialization failure instead of the
      // field's own message.
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        setError({ field: "port", message: "端口必须是 1-65535 之间的整数。" });
        return;
      }
      form.port = value;
    }
    const logging = loggingFor(policy, logPath);
    if (logging !== undefined) form.logging = logging;
    // Only what the user chose is written (#66): leaving the mode alone means
    // the file says nothing about it, exactly as every entry written before
    // these fields did.
    if (display === "window") {
      form.display = "window";
      if (manageLifecycle) form.lifecycle = "managed";
    }

    setError(null);
    setSubmitting(true);
    try {
      const result = await onSubmit(form);
      if (!result.ok) setError({ field: result.field, message: result.message });
    } finally {
      setSubmitting(false);
    }
  };

  const placedField = errorPlacement(error, policy);
  /** The advice, only while it is still about the command on screen. */
  const shownAdvice =
    scan === null && advisedFor?.command === command.trim() && advisedFor.cwd === cwd.trim()
      ? advice
      : null;
  const shownCandidateAdvice =
    candidateAdvice?.command === command.trim() && candidateAdvice.cwd === cwd.trim()
      ? candidateAdvice.reason
      : null;

  /** The message for one input, when the refusal has been placed on it. */
  const errorFor = (field: string) => (placedField === field ? error?.message : null);

  return (
    <div className="dialog__backdrop" role="presentation">
      <form
        ref={dialog}
        tabIndex={-1}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-application-title"
        onSubmit={submit}
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="add-application-title">
            {editing ? "编辑应用" : "添加应用"}
          </h2>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>

        <p className="dialog__lead">
          {editing
            ? "修改会写回配置文件，并立即更新会话列表；正在运行的应用需先停止。"
            : "表单是保存前可编辑的配置预览。保存后会出现在会话列表，下次打开 Hub 仍然可用；需要运行时，再到会话页点击“启动”。"}
        </p>

        <div className="dialog__body">
          <label className="dialog__field">
            <span className="dialog__label">
              名称 <span className="dialog__required">必填</span>
            </span>
            <input
              className="dialog__input"
              value={name}
              onChange={(event) => {
                dirty.current.add("name");
                setName(event.target.value);
              }}
              placeholder="ComfyUI"
            />
            {errorFor("name") && <span className="dialog__field-error">{errorFor("name")}</span>}
          </label>

          <label className="dialog__field" htmlFor="application-cwd">
            <span className="dialog__label">
              工作目录 <span className="dialog__required">必填</span>
            </span>
            <div className="dialog__path">
              <input
                className="dialog__input dialog__input--mono"
                id="application-cwd"
                value={cwd}
                onChange={(event) => editLaunch("cwd", event.target.value)}
                placeholder="D:\Tools\ComfyUI_windows_portable"
              />
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                aria-label="选择应用目录"
                disabled={picking || !onPickPath}
                onClick={() => void choosePath("directory")}
              >
                <FolderOpen size={14} />
                选择目录
              </button>
            </div>
            <span className="dialog__hint">
              {picking ? "正在选择或扫描…" : "选择目录后查找启动文件；不会执行程序。"}
            </span>
            {errorFor("cwd") && <span className="dialog__field-error">{errorFor("cwd")}</span>}
          </label>

          <label className="dialog__field" htmlFor="application-command">
            <span className="dialog__label">
              启动命令 <span className="dialog__required">必填</span>
            </span>
            <div className="dialog__path">
              <input
                className="dialog__input dialog__input--mono"
                id="application-command"
                value={command}
                onChange={(event) => editLaunch("command", event.target.value)}
                placeholder="python main.py"
              />
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                aria-label="选择启动文件"
                disabled={picking || !onPickPath}
                onClick={() => void choosePath("program")}
              >
                <FileSearch size={14} />
                选择文件
              </button>
            </div>
            {errorFor("command") && (
              <span className="dialog__field-error">{errorFor("command")}</span>
            )}
          </label>

          {scan !== null && (
            <LaunchCandidatePicker
              scan={scan}
              goal={goal}
              selectedPath={selectedPath}
              onGoalChange={setGoal}
              onSelect={(path) => {
                setSelectedPath(path);
                setCandidateNotice(null);
              }}
              onApply={() => {
                const candidate = scan.candidates.find((item) => item.path === selectedPath);
                if (candidate) applyCandidate(candidate);
              }}
              disabled={picking || submitting}
            />
          )}
          {candidateNotice && (
            <p className="dialog__hint" role="status">
              {candidateNotice}
            </p>
          )}
          {scanError !== null && (
            <p role="alert" className="dialog__error">
              {scanError}
            </p>
          )}

          <div className="dialog__row">
            <label className="dialog__field">
              <span className="dialog__label">端口</span>
              <input
                className="dialog__input dialog__input--mono"
                value={port}
                inputMode="numeric"
                onChange={(event) => {
                  dirty.current.add("port");
                  setPort(event.target.value);
                }}
                placeholder="8188"
              />
              <span className="dialog__hint">
                健康检查使用此端口；留空则不做端口检查。尚未启动或探测，端口存在不证明服务归属。
              </span>
              {errorFor("port") && <span className="dialog__field-error">{errorFor("port")}</span>}
            </label>
            <label className="dialog__field" htmlFor="application-url">
              <span className="dialog__label">网页地址</span>
              <div className="dialog__address">
                <select
                  className="dialog__input"
                  aria-label="地址协议"
                  value={protocol}
                  onChange={(event) => setProtocol(event.target.value)}
                >
                  <option value="http://">http://</option>
                  <option value="https://">https://</option>
                </select>
                <input
                  className="dialog__input dialog__input--mono"
                  id="application-url"
                  aria-label="网页地址"
                  value={url}
                  onChange={(event) => {
                    dirty.current.add("url");
                    const value = event.target.value;
                    const match = value.match(/^(https?:\/\/)(.*)$/i);
                    if (match) {
                      setProtocol(match[1].toLowerCase());
                      setUrl(match[2]);
                    } else setUrl(value);
                  }}
                  placeholder="127.0.0.1:8188（可选）"
                />
              </div>
              {errorFor("url") && <span className="dialog__field-error">{errorFor("url")}</span>}
            </label>
          </div>

          <label className="dialog__field">
            <span className="dialog__label">用途</span>
            <input
              className="dialog__input"
              value={purpose}
              onChange={(event) => setPurpose(event.target.value)}
              placeholder="图像生成后端，队列里经常会有长时间任务。"
            />
            {errorFor("purpose") && (
              <span className="dialog__field-error">{errorFor("purpose")}</span>
            )}
          </label>

          <label className="dialog__field">
            <span className="dialog__label">关闭影响</span>
            <input
              className="dialog__input"
              value={closeImpact}
              onChange={(event) => setCloseImpact(event.target.value)}
              placeholder="停止会中断当前生成；队列中的任务会丢失。"
            />
            {errorFor("close_impact") && (
              <span className="dialog__field-error">{errorFor("close_impact")}</span>
            )}
          </label>

          <label className="dialog__field">
            <span className="dialog__label">日志策略</span>
            <select
              className="dialog__input"
              value={policy}
              onChange={(event) => {
                dirty.current.add("policy");
                setPolicy(event.target.value);
              }}
            >
              {logPoliciesFor(display).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <span className="dialog__hint">
              {logPoliciesFor(display).find((option) => option.value === policy)?.hint}
            </span>
            {errorFor("logging.source") && (
              <span className="dialog__field-error">{errorFor("logging.source")}</span>
            )}
          </label>

          {policy === "external" && (
            <label className="dialog__field" htmlFor="application-log">
              <span className="dialog__label">应用日志文件</span>
              <input
                className="dialog__input dialog__input--mono"
                id="application-log"
                value={logPath}
                onChange={(event) => {
                  dirty.current.add("log");
                  setLogPath(event.target.value);
                }}
                placeholder="D:\Tools\ComfyUI\logs\app.log"
              />
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={picking || !onPickPath}
                onClick={() => void choosePath("log")}
              >
                选择日志文件
              </button>
              {errorFor("logging.path") && (
                <span className="dialog__field-error">{errorFor("logging.path")}</span>
              )}
            </label>
          )}

          {/* The display choice (#66), with what the Hub could confirm about
              this command beside it. The recommendation is advice, never a
              decision: the control is the user's, and the sentence says what was
              looked at so it can be checked rather than trusted. */}
          <div className="dialog__field">
            <span className="dialog__label">显示方式</span>
            <div className="dialog__choices" role="radiogroup" aria-label="显示方式">
              {DISPLAY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={display === option.value}
                  className={`dialog__choice${display === option.value ? " dialog__choice--on" : ""}`}
                  onClick={() => chooseDisplay(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <span className="dialog__hint">{displayHint(display, shownAdvice)}</span>
            {scan !== null && (
              <span className="dialog__hint">
                用途分析优先于旧的控制台显示建议；仅预览候选不会改变显示方式。
              </span>
            )}
            {shownCandidateAdvice && (
              <span className="dialog__hint">
                已采用入口的目标理由：{shownCandidateAdvice} 当前字段仍以你的修改为准。
              </span>
            )}
          </div>

          {display === "window" && (
            <label className="dialog__field dialog__field--check">
              <input
                type="checkbox"
                checked={manageLifecycle}
                onChange={(event) => {
                  dirty.current.add("lifecycle");
                  setManageLifecycle(event.target.checked);
                }}
              />
              <span className="dialog__label">由 Hub 管理生命周期</span>
              <span className="dialog__hint">
                勾选后「停止全部」和退出 Hub 会一并停止它；不勾选时它由自己管理，退出 Hub
                不会关闭它。
              </span>
              {errorFor("lifecycle") && (
                <span className="dialog__field-error">{errorFor("lifecycle")}</span>
              )}
            </label>
          )}

          {error && placedField === null && (
            <p className="dialog__error" role="alert">
              {error.message}
            </p>
          )}
        </div>

        <footer className="dialog__foot">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={submitting}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn btn--primary btn--sm"
            disabled={submitting || picking}
          >
            {submitting ? "正在保存…" : editing ? "保存修改" : "保存应用"}
          </button>
        </footer>
      </form>
    </div>
  );
}
