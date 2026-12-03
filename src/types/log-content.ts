export interface LogContentDto {
  sessionId: string;
  runId: string | null;
  path: string;
  text: string;
  startOffset: number;
  nextOffset: number;
  totalBytes: number;
  endOfFile: boolean;
  reset: boolean;
}

export function isLogContentDto(value: unknown): value is LogContentDto {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  const offsets = [data.startOffset, data.nextOffset, data.totalBytes];
  return (
    typeof data.sessionId === "string" &&
    (data.runId === null || typeof data.runId === "string") &&
    typeof data.path === "string" &&
    typeof data.text === "string" &&
    offsets.every((offset) => Number.isSafeInteger(offset) && (offset as number) >= 0) &&
    (data.startOffset as number) <= (data.nextOffset as number) &&
    (data.nextOffset as number) <= (data.totalBytes as number) &&
    typeof data.endOfFile === "boolean" &&
    typeof data.reset === "boolean"
  );
}
