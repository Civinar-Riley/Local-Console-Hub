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

export type LiveLogSource = "file" | "command";
export type LiveLogState = "waiting" | "connected" | "exited" | "error" | "closed";

export interface LiveLogCursor {
  offset: number;
  fileId?: string;
  anchor?: string;
  viewerRunId?: string;
}

export interface LiveLogChunk {
  sessionId: string;
  source: LiveLogSource;
  viewerRunId?: string;
  text: string;
  startOffset: number;
  nextOffset: number;
  totalBytes: number;
  hasMore: boolean;
  reset: boolean;
  state: LiveLogState;
  message?: string;
  cursor: LiveLogCursor;
}

const LIVE_STATES: readonly LiveLogState[] = ["waiting", "connected", "exited", "error", "closed"];

export function isLiveLogChunk(value: unknown): value is LiveLogChunk {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  const cursor = data.cursor;
  if (typeof cursor !== "object" || cursor === null) return false;
  const position = cursor as Record<string, unknown>;
  const offsets = [data.startOffset, data.nextOffset, data.totalBytes, position.offset];
  return (
    typeof data.sessionId === "string" &&
    (data.source === "file" || data.source === "command") &&
    typeof data.text === "string" &&
    offsets.every((offset) => Number.isSafeInteger(offset) && (offset as number) >= 0) &&
    (data.startOffset as number) <= (data.nextOffset as number) &&
    (data.nextOffset as number) <= (data.totalBytes as number) &&
    position.offset === data.nextOffset &&
    typeof data.hasMore === "boolean" &&
    typeof data.reset === "boolean" &&
    LIVE_STATES.includes(data.state as LiveLogState) &&
    [data.viewerRunId, data.message, position.fileId, position.anchor, position.viewerRunId].every(
      (field) => field === undefined || typeof field === "string",
    ) &&
    (data.source !== "command" || data.viewerRunId === position.viewerRunId)
  );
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
