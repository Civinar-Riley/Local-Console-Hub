import {
  isConfigReportDto,
  isSessionConfigDto,
  type ConfigReportDto,
  type SessionConfigDto,
} from "./config";
import type { UiPreferences } from "./ui-preferences";
import { isUiPreferences } from "../components/highlight-rules/preferences";

export interface ConfigImportEntry {
  index: number;
  id?: string;
  name?: string;
  kind: "add" | "replace" | "unchanged" | "invalid" | "conflict";
  messages: string[];
  changedFields: string[];
  current?: SessionConfigDto;
  incoming?: SessionConfigDto;
  requiresConfirmation: boolean;
}

export interface ConfigImportPreview {
  originalConfig: string | null;
  entries: ConfigImportEntry[];
  errors: string[];
  uiPreferences?: UiPreferences;
}

export interface ConfigMaintenanceResult {
  report: ConfigReportDto;
  changes: Array<{
    sessionId: string;
    name: string;
    action: "added" | "updated" | "removed" | "unchanged" | "deferred" | "skipped" | "invalid";
    message: string;
  }>;
  preferences?: UiPreferences;
  preferencesError?: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function isConfigImportPreview(value: unknown): value is ConfigImportPreview {
  return (
    object(value) &&
    (value.originalConfig === null || typeof value.originalConfig === "string") &&
    strings(value.errors) &&
    (value.uiPreferences === undefined || isUiPreferences(value.uiPreferences)) &&
    Array.isArray(value.entries) &&
    value.entries.every(
      (entry) =>
        object(entry) &&
        Number.isInteger(entry.index) &&
        Number(entry.index) > 0 &&
        (entry.id === undefined || typeof entry.id === "string") &&
        (entry.name === undefined || typeof entry.name === "string") &&
        ["add", "replace", "unchanged", "invalid", "conflict"].includes(String(entry.kind)) &&
        strings(entry.messages) &&
        strings(entry.changedFields) &&
        typeof entry.requiresConfirmation === "boolean" &&
        (entry.current === undefined || isSessionConfigDto(entry.current)) &&
        (entry.incoming === undefined || isSessionConfigDto(entry.incoming)),
    )
  );
}

export function isConfigMaintenanceResult(value: unknown): value is ConfigMaintenanceResult {
  return (
    object(value) &&
    isConfigReportDto(value.report) &&
    (value.preferences === undefined || isUiPreferences(value.preferences)) &&
    (value.preferencesError === undefined || typeof value.preferencesError === "string") &&
    Array.isArray(value.changes) &&
    value.changes.every(
      (change) =>
        object(change) &&
        typeof change.sessionId === "string" &&
        typeof change.name === "string" &&
        ["added", "updated", "removed", "unchanged", "deferred", "skipped", "invalid"].includes(
          String(change.action),
        ) &&
        typeof change.message === "string",
    )
  );
}
