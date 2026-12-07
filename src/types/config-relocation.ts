export interface ConfigRelocationPreview {
  originalConfig: string;
  index: number;
  sessionId: string;
  name: string;
  cwd: string;
  command: string;
  sessionType: "service" | "terminal";
  initialCommand: string | null;
}

export interface ConfigRelocationForm {
  originalConfig: string;
  index: number;
  sessionId: string;
  cwd: string;
  command: string;
  initialCommand: string | null;
  commandConfirmed: boolean;
}

export function isConfigRelocationPreview(value: unknown): value is ConfigRelocationPreview {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    Number.isInteger(item.index) &&
    Number(item.index) > 0 &&
    ["originalConfig", "sessionId", "name", "cwd", "command"].every(
      (field) => typeof item[field] === "string",
    ) &&
    (item.sessionType === "service" || item.sessionType === "terminal") &&
    (item.initialCommand === null || typeof item.initialCommand === "string")
  );
}

export function commandContainsDirectory(command: string, directory: string): boolean {
  const normalize = (text: string) => text.replaceAll("\\", "/").toLocaleLowerCase();
  return directory.trim() !== "" && normalize(command).includes(normalize(directory.trim()));
}
