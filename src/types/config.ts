/**
 * Frontend mirror of the backend config DTOs (src-tauri/src/config/dto.rs).
 *
 * The authoritative definitions live in Rust; these TypeScript types plus
 * their runtime guards are the typed frontend side of the contract
 * (MVP_IMPLEMENTATION_SPEC.md §4/§13). T04 (Session Core IPC) and T06 (UI
 * shell fixtures) consume these shapes without re-mapping.
 *
 * String *values* deliberately keep the YAML vocabulary — "on_error",
 * "service", "captured" — so config files, backend enums and UI labels
 * share one set of words.
 */

/** Session kind: managed process or interactive shell. */
export type SessionTypeValue = "service" | "terminal";

/** Log mode after `auto` resolution; `auto` never reaches the frontend. */
export type EffectiveLogModeValue = "off" | "always" | "on_error" | "manual";

/** Where a session's log content comes from. */
export type LogSourceValue = "none" | "captured" | "external" | "command";

/** Startup state of the config file, distinct from an empty valid file. */
export type ConfigFileStatusValue = "missing" | "loaded" | "unreadable" | "unavailable";

/**
 * Where a configured application is displayed (#66, spec #59 decision 8).
 *
 * `"internal"` hosts the command on a console the Hub owns; `"window"` keeps
 * the window *and* console the application provides for itself, so there is
 * nothing for the Hub to render.
 */
export type DisplayModeValue = "internal" | "window";

/**
 * Who ends an application's run (#66).
 *
 * A second dimension rather than a third display mode: `"managed"` puts the run
 * under the Hub's stop rules (Stop All and Exit include it), `"independent"`
 * leaves it to the application.
 */
export type LifecycleOwnerValue = "managed" | "independent";

/** Whether the entry keeps running or hands off to a separately tracked service. */
export type LaunchBehaviorValue = "persistent" | "launcher";

export interface ServiceTargetDto {
  program: string;
  args: string[];
  /** Literal path to a PID file; the file may be created after launch. */
  pidFile?: string;
}

export interface LaunchConfigDto {
  behavior: LaunchBehaviorValue;
  target?: ServiceTargetDto;
  /** 1–600 seconds; the backend resolves the default to 30. */
  waitSeconds: number;
}

/** Bounded retries after an unexpected managed-service exit. */
export interface RetryConfigDto {
  maxAttempts: number;
  intervalSeconds: number;
}

/** Effective logging state of a session (LOGGING.md §1.4: the UI must
 * reveal whether persistence is active and where it writes). */
export interface EffectiveLoggingDto {
  mode: EffectiveLogModeValue;
  source: LogSourceValue;
  /** Application-owned log path; only present for source "external". */
  externalPath?: string;
  /** Independent viewer command; only present for source "command". */
  command?: string;
  /** Viewer working directory; absent inherits the application's cwd. */
  cwd?: string;
}

/** One validated session configuration. */
export interface SessionConfigDto {
  id: string;
  name: string;
  sessionType: SessionTypeValue;
  cwd?: string;
  /** Service sessions only. */
  command?: string;
  /** Service sessions only; http(s) URL. */
  url?: string;
  /** Service sessions only; 1-65535. */
  port?: number;
  purpose?: string;
  closeImpact?: string;
  /** Terminal sessions only. */
  shell?: string;
  initialCommand?: string;
  /** Literal overrides applied only to this application's child processes. */
  env?: Record<string, string>;
  /**
   * Where this entry is displayed (#66). Always present: "internal" is a fact
   * about the entry, not an absence, so a UI never has to infer it.
   */
  display: DisplayModeValue;
  /** Who ends this entry's run (#66). Always present. */
  lifecycle: LifecycleOwnerValue;
  /** Service sessions only; omission retains the existing persistent entry behavior. */
  launch?: LaunchConfigDto;
  /** Service sessions only; omission means automatic retry is disabled. */
  retry?: RetryConfigDto;
  logging: EffectiveLoggingDto;
  /**
   * Whether this session was created from the window rather than loaded from
   * the config file (#62). Absent means configured — the backend omits the
   * flag for a session that came from the file, so an older payload and a
   * configured session are the same thing here.
   *
   * It is the one difference a row's controls act on: a temporary terminal can
   * be removed once it has ended, and is never restored after the app exits.
   */
  temporary?: boolean;
}

/** One actionable configuration problem; index 0 means file-level. */
export interface SessionConfigErrorDto {
  index: number;
  sessionId?: string;
  field?: string;
  message: string;
}

/** Result of loading the config file: valid sessions plus per-session
 * errors. One broken entry never removes the others. */
export interface ConfigReportDto {
  fileStatus: ConfigFileStatusValue;
  configPath?: string;
  sessions: SessionConfigDto[];
  errors: SessionConfigErrorDto[];
}

/**
 * The "添加应用" form, as the dialog sends it (src-tauri/src/app/applications.rs).
 *
 * `name`, `cwd` and `command` are the required three; the rest is optional and
 * is validated by the config layer, which is also what decides the defaults
 * when `logging` is absent. Empty optional inputs are omitted rather than sent
 * as empty strings — an empty string is a value the config layer rejects as a
 * typo, and a blank box is not a typo.
 */
export interface NewApplicationFormDto {
  name: string;
  cwd: string;
  command: string;
  purpose?: string;
  closeImpact?: string;
  port?: number;
  url?: string;
  /**
   * Where the application is displayed (#66). Omitted when the user left the
   * form's default alone, so a write does not freeze a default into the file;
   * the config layer then reads the same thing the absence has always meant.
   */
  display?: DisplayModeValue;
  /** Who ends the run (#66); only meaningful together with `display: "window"`. */
  lifecycle?: LifecycleOwnerValue;
  launch?: LaunchConfigDto;
  retry?: RetryConfigDto;
  env?: Record<string, string>;
  logging?: {
    /** `auto` is accepted and resolved by the config layer. */
    mode?: "off" | "always" | "on_error" | "manual" | "auto";
    source?: LogSourceValue;
    /** Application-owned log file; only with `source: "external"`. */
    path?: string;
    /** Viewer command, submitted verbatim; only with `source: "command"`. */
    command?: string;
    /** Optional viewer cwd; omission inherits the application's directory. */
    cwd?: string;
  };
}

/**
 * The "保存启动配置" form, as the dialog sends it (#65,
 * src-tauri/src/app/terminals.rs).
 *
 * The launch method is deliberately absent: the shell and the working
 * directory are read from the terminal being saved, so this form carries only
 * the words the Hub cannot know. `name` is required — it is what the row will
 * be called after a restart — and the two optional fields are the free text
 * D-027 gives both session types.
 */
export interface SaveTerminalFormDto {
  name: string;
  purpose?: string;
  closeImpact?: string;
}

/**
 * A save from a form that was refused.
 *
 * Shared by the two entries that save a launch configuration (#64's "添加
 * 应用" and #65's "保存启动配置"), because the backend answers both with one
 * shape (src-tauri/src/app/form.rs) and two declarations of it would be two
 * places to forget one of them. `field` names the form input the message
 * belongs to when one of the config layer's validations refused it, so a
 * dialog can put the sentence beside the offending box instead of only in a
 * banner.
 */
export interface FormErrorDto {
  field?: string;
  message: string;
}

/**
 * The answer to one form save (#64, #65).
 *
 * One type for both ends of the call — the registry hook that performs it and
 * the dialog that renders it — because the success half carries the id the
 * workspace selects and the failure half carries the field the dialog places
 * the message on.
 */
export type FormSaveOutcome =
  { ok: true; sessionId: string } | { ok: false; message: string; field?: string };

/**
 * Runtime guard for a refusal a form's dialog can place.
 *
 * It excludes anything carrying a session-error `kind`, which a save never
 * produces: a `SessionErrorDto` also has a string `message` and no `field`, so
 * without the exclusion a refused lifecycle command would be read as a form
 * refusal and shown without the operation that actually failed.
 */
export function isFormErrorDto(value: unknown): value is FormErrorDto {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.message === "string" &&
    candidate.kind === undefined &&
    (candidate.field === undefined || typeof candidate.field === "string")
  );
}

/**
 * What the Hub could confirm about a launch method's display mode (#66).
 *
 * The answer to `recommend_display`: `recommended` is present only when this
 * build *confirmed* the launch method brings a console of its own, and `reason`
 * always says what it looked at — which is what keeps the recommendation
 * checkable rather than an "automatic recognition" claim (spec #59 decision 9).
 */
export interface DisplayAdviceDto {
  recommended?: DisplayModeValue;
  reason: string;
  /** The executable the command resolved to, when it resolved. */
  program?: string;
}

/** Every valid display mode, for runtime guards on both sides of the contract. */
export const DISPLAY_MODES: readonly DisplayModeValue[] = ["internal", "window"];

/** Every valid lifecycle owner, for runtime guards on both sides of the contract. */
export const LIFECYCLE_OWNERS: readonly LifecycleOwnerValue[] = ["managed", "independent"];

/** Runtime guard for the display advice the form reads. */
export function isDisplayAdviceDto(value: unknown): value is DisplayAdviceDto {
  if (!isObject(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.reason === "string" &&
    (candidate.recommended === undefined ||
      DISPLAY_MODES.includes(candidate.recommended as DisplayModeValue)) &&
    optionalString(candidate, "program")
  );
}

const SESSION_TYPES: readonly SessionTypeValue[] = ["service", "terminal"];
const CONFIG_FILE_STATUSES: readonly ConfigFileStatusValue[] = [
  "missing",
  "loaded",
  "unreadable",
  "unavailable",
];

/** Every valid log mode, for runtime guards on both sides of the contract. */
export const LOG_MODES: readonly EffectiveLogModeValue[] = ["off", "always", "on_error", "manual"];

/** Every valid log source, for runtime guards on both sides of the contract. */
export const LOG_SOURCES: readonly LogSourceValue[] = ["none", "captured", "external", "command"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(source: Record<string, unknown>, key: string): boolean {
  const value = source[key];
  return value === undefined || typeof value === "string";
}

/** Runtime guard for values received from the backend config layer. */
export function isSessionConfigDto(value: unknown): value is SessionConfigDto {
  if (!isObject(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.name !== "string" ||
    !SESSION_TYPES.includes(candidate.sessionType as SessionTypeValue) ||
    // Both #66 dimensions are required, not optional: the backend always
    // states them, and a payload missing one is not a session this UI can
    // render honestly (it would have to guess the display mode).
    !DISPLAY_MODES.includes(candidate.display as DisplayModeValue) ||
    !LIFECYCLE_OWNERS.includes(candidate.lifecycle as LifecycleOwnerValue)
  ) {
    return false;
  }
  for (const key of [
    "cwd",
    "command",
    "url",
    "purpose",
    "closeImpact",
    "shell",
    "initialCommand",
  ]) {
    if (!optionalString(candidate, key)) {
      return false;
    }
  }
  if (
    candidate.env !== undefined &&
    (!isObject(candidate.env) ||
      Array.isArray(candidate.env) ||
      !Object.values(candidate.env).every((item) => typeof item === "string"))
  )
    return false;
  if (candidate.port !== undefined && typeof candidate.port !== "number") {
    return false;
  }
  if (candidate.temporary !== undefined && typeof candidate.temporary !== "boolean") {
    return false;
  }
  if (
    candidate.launch !== undefined &&
    (candidate.sessionType !== "service" || !isLaunchConfigDto(candidate.launch))
  ) {
    return false;
  }
  if (
    candidate.retry !== undefined &&
    (candidate.sessionType !== "service" ||
      candidate.lifecycle !== "managed" ||
      !isRetryConfigDto(candidate.retry))
  ) {
    return false;
  }
  if (!isEffectiveLoggingDto(candidate.logging)) return false;
  return candidate.sessionType === "service" || candidate.logging.source !== "command";
}

/** Runtime guard for the service identity used after an entry hands off. */
export function isLaunchConfigDto(value: unknown): value is LaunchConfigDto {
  if (!isObject(value) || Array.isArray(value)) return false;
  if (
    typeof value.waitSeconds !== "number" ||
    !Number.isInteger(value.waitSeconds) ||
    value.waitSeconds < 1 ||
    value.waitSeconds > 600
  ) {
    return false;
  }
  if (value.behavior === "persistent") {
    return value.target === undefined && value.waitSeconds === 30;
  }
  if (value.behavior !== "launcher" || !isObject(value.target) || Array.isArray(value.target)) {
    return false;
  }
  const target = value.target;
  return (
    typeof target.program === "string" &&
    target.program.trim() !== "" &&
    Array.isArray(target.args) &&
    target.args.every((arg) => typeof arg === "string") &&
    optionalString(target, "pidFile") &&
    (target.pidFile === undefined || (target.pidFile as string).trim() !== "")
  );
}

export function isRetryConfigDto(value: unknown): value is RetryConfigDto {
  if (!isObject(value) || Array.isArray(value)) return false;
  return (
    typeof value.maxAttempts === "number" &&
    Number.isInteger(value.maxAttempts) &&
    value.maxAttempts >= 1 &&
    value.maxAttempts <= 10 &&
    typeof value.intervalSeconds === "number" &&
    Number.isInteger(value.intervalSeconds) &&
    value.intervalSeconds >= 1 &&
    value.intervalSeconds <= 3600
  );
}

/** Runtime guard for the effective logging block, including source-owned fields. */
export function isEffectiveLoggingDto(value: unknown): value is EffectiveLoggingDto {
  if (!isObject(value) || Array.isArray(value)) return false;
  if (
    !LOG_MODES.includes(value.mode as EffectiveLogModeValue) ||
    !LOG_SOURCES.includes(value.source as LogSourceValue) ||
    !optionalString(value, "externalPath") ||
    !optionalString(value, "command") ||
    !optionalString(value, "cwd")
  ) {
    return false;
  }
  if (value.source === "command") {
    return (
      value.mode === "off" &&
      typeof value.command === "string" &&
      value.command.trim() !== "" &&
      value.externalPath === undefined &&
      (value.cwd === undefined || (value.cwd as string).trim() !== "")
    );
  }
  if (value.command !== undefined || value.cwd !== undefined) return false;
  if (value.source === "external") {
    return typeof value.externalPath === "string" && value.externalPath.trim() !== "";
  }
  return value.externalPath === undefined;
}

/** Runtime guard for a whole config report. */
export function isConfigReportDto(value: unknown): value is ConfigReportDto {
  if (!isObject(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    !CONFIG_FILE_STATUSES.includes(candidate.fileStatus as ConfigFileStatusValue) ||
    !optionalString(candidate, "configPath") ||
    !Array.isArray(candidate.sessions) ||
    !Array.isArray(candidate.errors)
  ) {
    return false;
  }
  return (
    candidate.sessions.every(isSessionConfigDto) && candidate.errors.every(isSessionConfigErrorDto)
  );
}

/** Runtime guard for one config error entry. */
export function isSessionConfigErrorDto(value: unknown): value is SessionConfigErrorDto {
  if (!isObject(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.index === "number" &&
    Number.isInteger(candidate.index) &&
    typeof candidate.message === "string" &&
    optionalString(candidate, "sessionId") &&
    optionalString(candidate, "field")
  );
}
