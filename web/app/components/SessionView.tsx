/* eslint-disable @typescript-eslint/no-explicit-any -- OpenAI and Anthropic response blocks are runtime JSON. */

import { Fragment, memo, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  FileText,
  GitBranch,
  Loader2,
  MessageSquareText,
  Timer,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import type {
  RequestRecord,
  SessionDetail,
  SessionSummary,
  ToolExecutionWindow,
} from "../types";
import { normalizeAssistantResponse } from "../utils/assistantResponse";
import { getUsage } from "../utils/models";
import { getSystemInstructions } from "../utils/systemInstructions";
import ErrorNotice from "./ErrorNotice";
import SystemInstructions from "./SystemInstructions";

interface SessionViewProps {
  sessions: SessionSummary[];
  total: number;
  selectedSessionId: string | null;
  detail: SessionDetail | null;
  isLoadingList: boolean;
  isLoadingDetail: boolean;
  listError?: string;
  detailError?: string;
  onSelectSession: (sessionId: string) => void;
  onPrefetchSession?: (sessionId: string) => void;
  onLoadMore?: () => void;
  onOpenRequest: (request: RequestRecord) => void;
}

// Long enough to ignore items the pointer merely passes over.
const PREFETCH_HOVER_MS = 60;

interface TimelineToolCall {
  id?: string;
  name: string;
  arguments?: unknown;
}

interface TimelineToolResult {
  content: unknown;
  isError: boolean;
}

interface UserPromptEvent {
  prompt: string;
  turn: number;
}

type RequestHistoryItem =
  | { kind: "prompt"; prompt: string }
  | { kind: "tool"; call: TimelineToolCall }
  | { kind: "boundary" };

type HistoryTimelineItem =
  | { kind: "prompt"; event: UserPromptEvent }
  | { kind: "tool"; call: TimelineToolCall };

interface UserPromptTimeline {
  initialHistory: HistoryTimelineItem[];
  followUpsByRequest: Map<string, UserPromptEvent[]>;
  turnByRequest: Map<string, number>;
  turnCount: number;
}

interface WaterfallRange {
  startMs: number;
  durationMs: number;
}

interface TurnTiming extends WaterfallRange {
  turn: number;
  endMs: number;
  userWaitBeforeMs: number;
}

interface SessionTimingMetrics {
  turns: Map<number, TurnTiming>;
  activeElapsedMs: number;
  userWaitMs: number;
  sessionSpanMs: number;
}

interface SessionContextMetrics {
  inputTokens: number;
  inputTokensCached: number | null;
  outputTokens: number;
  prefixCacheHitRate: number | null;
}

const STATUS_STYLES: Record<
  string,
  { label: string; className: string; dot: string }
> = {
  completed: {
    label: "Completed",
    className: "bg-emerald-50 text-emerald-700 border-emerald-200",
    dot: "bg-emerald-500",
  },
  error: {
    label: "Error",
    className: "bg-red-50 text-red-700 border-red-200",
    dot: "bg-red-500",
  },
  interrupted: {
    label: "Interrupted",
    className: "bg-red-50 text-red-700 border-red-200",
    dot: "bg-red-500",
  },
  pending: {
    label: "Pending",
    className: "bg-amber-50 text-amber-700 border-amber-200",
    dot: "bg-amber-500",
  },
  "awaiting-tool": {
    label: "Tool call",
    className: "bg-blue-50 text-blue-700 border-blue-200",
    dot: "bg-blue-500",
  },
  "awaiting-result": {
    label: "No parent result",
    className: "bg-amber-50 text-amber-700 border-amber-200",
    dot: "bg-amber-500",
  },
  captured: {
    label: "Captured",
    className: "bg-gray-50 text-gray-600 border-gray-200",
    dot: "bg-gray-400",
  },
};

function statusStyle(status: string) {
  return STATUS_STYLES[status] ?? STATUS_STYLES.captured;
}

function formatCompactNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return value.toLocaleString();
}

function formatCount(value: number, noun: string) {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function formatDuration(milliseconds: number) {
  if (milliseconds < 1_000) return `${milliseconds}ms`;
  const seconds = milliseconds / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 1 : 2)}s`;
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m ${remainingSeconds}s`;
}

function relativeDate(timestamp: string) {
  const date = new Date(timestamp);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay)
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function timestampHasSubsecondPrecision(timestamp: string) {
  const separator = timestamp.indexOf("T");
  return separator >= 0 && timestamp.slice(separator + 1).includes(".");
}

function stripContextBlocks(value: string) {
  return value
    .replace(/<user_memory_context>[\s\S]*?<\/user_memory_context>/g, "")
    .replace(/<memory_maintenance_job>[\s\S]*?<\/memory_maintenance_job>/g, "")
    .replace(/<lumi_workspace>[\s\S]*?<\/lumi_workspace>/g, "")
    .trim();
}

function userPromptText(content: unknown) {
  if (typeof content === "string") return stripContextBlocks(content);
  if (!Array.isArray(content)) return "";

  const text = content
    .map((block: any) => {
      if (typeof block === "string") return block;
      if (!block || typeof block !== "object") return "";
      if (
        block.type === "tool_result" ||
        block.type === "function_call_output"
      ) {
        return "";
      }
      if (
        typeof block.text === "string" &&
        (!block.type || block.type === "text" || block.type === "input_text")
      ) {
        return block.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
  return stripContextBlocks(text);
}

// Keep source positions before separating prompts from tools. Adjacent user
// messages (e.g. Codex context followed by the task) belong to one user turn;
// assistant messages and tool results are boundaries, even without visible text.
function requestHistoryItems(request: RequestRecord): RequestHistoryItem[] {
  const items: RequestHistoryItem[] = [];
  const prompt = (content: unknown) => {
    const text = userPromptText(content);
    if (!text) return;
    const previous = items.at(-1);
    if (previous?.kind === "prompt") previous.prompt += `\n\n${text}`;
    else items.push({ kind: "prompt", prompt: text });
  };
  const boundary = () => items.push({ kind: "boundary" });
  const tool = (call: TimelineToolCall) => items.push({ kind: "tool", call });

  for (const message of request.body?.messages ?? []) {
    if (message.role !== "user") boundary();
    if (message.role === "user" && typeof message.content === "string")
      prompt(message.content);
    for (const call of message.tool_calls ?? []) {
      tool({
        id: call.id ?? call.call_id,
        name: call.function?.name ?? "tool",
        arguments: parseArguments(call.function?.arguments),
      });
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === "tool_use") {
        tool({
          id: block.id,
          name: block.name ?? "tool",
          arguments: block.input,
        });
      } else if (block?.type === "tool_result") boundary();
      else if (message.role === "user") prompt([block]);
    }
  }
  const input = request.body?.input;
  if (typeof input === "string") prompt(input);
  else if (Array.isArray(input)) {
    for (const item of input) {
      if (item?.role === "user") prompt(item.content);
      else if (item?.type === "function_call") {
        tool({
          id: item.call_id ?? item.id,
          name: item.name ?? "tool",
          arguments: parseArguments(item.arguments),
        });
      } else boundary();
    }
  }
  return items;
}

function buildUserPromptTimeline(
  requests: RequestRecord[]
): UserPromptTimeline {
  const seenOccurrences = new Map<string, number>();
  const followUpsByRequest = new Map<string, UserPromptEvent[]>();
  const turnByRequest = new Map<string, number>();
  const initialHistory: HistoryTimelineItem[] = [];
  let turnCount = 0;

  for (const request of requests) {
    const requestOccurrences = new Map<string, number>();
    const followUps: UserPromptEvent[] = [];
    for (const item of requestHistoryItems(request)) {
      if (item.kind !== "prompt") {
        if (request === requests[0] && item.kind === "tool")
          initialHistory.push(item);
        continue;
      }
      const prompt = item.prompt;
      const occurrence = (requestOccurrences.get(prompt) ?? 0) + 1;
      requestOccurrences.set(prompt, occurrence);
      if (occurrence <= (seenOccurrences.get(prompt) ?? 0)) continue;

      turnCount += 1;
      const event = { prompt, turn: turnCount };
      if (request === requests[0])
        initialHistory.push({ kind: "prompt", event });
      else followUps.push(event);
      seenOccurrences.set(prompt, occurrence);
    }
    if (followUps.length > 0) {
      followUpsByRequest.set(request.requestId, followUps);
    }
    turnByRequest.set(request.requestId, Math.max(turnCount, 1));
  }

  return {
    initialHistory,
    followUpsByRequest,
    turnByRequest,
    turnCount,
  };
}

function parseArguments(value: unknown) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function responseToolCalls(request: RequestRecord): TimelineToolCall[] {
  const body = request.response?.body;
  const calls: TimelineToolCall[] = [];
  for (const item of body?.choices?.[0]?.message?.tool_calls ?? []) {
    calls.push({
      id: item?.id,
      name: item?.function?.name ?? "tool",
      arguments: parseArguments(item?.function?.arguments),
    });
  }
  for (const item of body?.content ?? []) {
    if (item?.type === "tool_use") {
      calls.push({
        id: item.id,
        name: item.name ?? "tool",
        arguments: item.input,
      });
    }
  }
  for (const item of body?.output ?? []) {
    if (item?.type === "function_call") {
      calls.push({
        id: item.call_id ?? item.id,
        name: item.name ?? "tool",
        arguments: parseArguments(item.arguments),
      });
    }
  }
  return calls;
}

function preCapturedHistory(
  requests: RequestRecord[],
  history: HistoryTimelineItem[]
): HistoryTimelineItem[] {
  const responseCallIds = new Set(
    requests
      .flatMap(responseToolCalls)
      .map((call) => call.id)
      .filter((id): id is string => Boolean(id))
  );
  const seen = new Set<string>();
  return history.filter((item) => {
    if (item.kind === "prompt") return true;
    const call = item.call;
    if (!call.id) return true;
    if (responseCallIds.has(call.id) || seen.has(call.id)) return false;
    seen.add(call.id);
    return true;
  });
}

function toolResults(requests: RequestRecord[]) {
  const results = new Map<string, TimelineToolResult>();
  const save = (id: unknown, content: unknown, isError = false) => {
    if (typeof id === "string" && id) results.set(id, { content, isError });
  };

  for (const request of requests) {
    for (const message of request.body?.messages ?? []) {
      if (message.role === "tool") {
        save(message.tool_call_id, message.content);
      }
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type === "tool_result") {
          save(block.tool_use_id, block.content, Boolean(block.is_error));
        }
      }
    }

    const input = request.body?.input;
    if (Array.isArray(input)) {
      for (const item of input) {
        if (item?.type === "function_call_output") {
          save(item.call_id ?? item.id, item.output, Boolean(item.is_error));
        }
      }
    }
  }
  return results;
}

function formatPayload(value: unknown) {
  if (value === undefined || value === null || value === "")
    return "No output captured";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function summarizeArguments(call: TimelineToolCall) {
  const args = call.arguments;
  if (!args || typeof args !== "object")
    return typeof args === "string" ? args : "";
  const record = args as Record<string, unknown>;
  if (call.name === "task") {
    return String(
      record.description ?? record.subagent_type ?? "Subagent task"
    );
  }
  for (const key of [
    "description",
    "command",
    "filePath",
    "path",
    "query",
    "name",
  ]) {
    if (typeof record[key] === "string" && record[key])
      return String(record[key]);
  }
  const keys = Object.keys(record);
  return keys.length ? keys.slice(0, 3).join(", ") : "";
}

function modelLabel(model?: string) {
  if (!model) return "Model";
  if (model.toLowerCase().includes("deepseek")) return "DeepSeek";
  if (model.toLowerCase().includes("atlas")) return "iFinD Atlas";
  return model;
}

function requestCompletedMs(request: RequestRecord) {
  const startMs = Date.parse(request.timestamp);
  if (!Number.isFinite(startMs)) return Number.NaN;
  const completedMs = request.response?.completedAt
    ? Date.parse(request.response.completedAt)
    : Number.NaN;
  const derivedMs =
    request.response?.responseTime !== undefined
      ? startMs + request.response.responseTime
      : startMs;
  return Math.max(
    startMs,
    Number.isFinite(completedMs) ? completedMs : startMs,
    derivedMs
  );
}

function sessionTimingMetrics(
  detail: SessionDetail,
  promptTimeline: UserPromptTimeline
): SessionTimingMetrics {
  const bounds = new Map<number, { startMs: number; endMs: number }>();
  const windowsByRequest = new Map(
    (detail.toolWindows ?? []).map((window) => [window.requestId, window])
  );
  const childByTaskCall = new Map(
    (detail.children ?? [])
      .filter((childDetail) => Boolean(childDetail.summary.taskCallId))
      .map((childDetail) => [
        childDetail.summary.taskCallId as string,
        childDetail,
      ])
  );

  for (const request of detail.requests) {
    const startMs = Date.parse(request.timestamp);
    if (!Number.isFinite(startMs)) continue;
    const turn = promptTimeline.turnByRequest.get(request.requestId) ?? 1;
    let endMs = requestCompletedMs(request);

    const toolWindow = windowsByRequest.get(request.requestId);
    const toolEndMs = toolWindow?.endTimestamp
      ? Date.parse(toolWindow.endTimestamp)
      : Number.NaN;
    if (Number.isFinite(toolEndMs)) endMs = Math.max(endMs, toolEndMs);

    for (const call of responseToolCalls(request)) {
      const childDetail = call.id ? childByTaskCall.get(call.id) : undefined;
      if (!childDetail) continue;
      const childStartMs = Date.parse(childDetail.summary.firstTimestamp);
      if (Number.isFinite(childStartMs)) {
        endMs = Math.max(
          endMs,
          childStartMs + childDetail.summary.elapsedTimeMs
        );
      }
    }

    const current = bounds.get(turn);
    bounds.set(turn, {
      startMs: current ? Math.min(current.startMs, startMs) : startMs,
      endMs: current ? Math.max(current.endMs, endMs) : endMs,
    });
  }

  const orderedBounds = [...bounds.entries()].sort(
    ([leftTurn], [rightTurn]) => leftTurn - rightTurn
  );
  if (orderedBounds.length === 0) {
    const startMs = Date.parse(detail.summary.firstTimestamp);
    const rangeStart = Number.isFinite(startMs) ? startMs : 0;
    const durationMs = Math.max(detail.summary.elapsedTimeMs, 1);
    const turn = {
      turn: 1,
      startMs: rangeStart,
      endMs: rangeStart + durationMs,
      durationMs,
      userWaitBeforeMs: 0,
    };
    return {
      turns: new Map([[1, turn]]),
      activeElapsedMs: durationMs,
      userWaitMs: 0,
      sessionSpanMs: durationMs,
    };
  }

  const summaryStartMs = Date.parse(detail.summary.firstTimestamp);
  if (Number.isFinite(summaryStartMs)) {
    orderedBounds[0][1].startMs = Math.min(
      orderedBounds[0][1].startMs,
      summaryStartMs
    );
    orderedBounds[orderedBounds.length - 1][1].endMs = Math.max(
      orderedBounds[orderedBounds.length - 1][1].endMs,
      summaryStartMs + detail.summary.elapsedTimeMs
    );
  }

  const turns = new Map<number, TurnTiming>();
  let previousEndMs: number | undefined;
  let activeThroughMs: number | undefined;
  let activeElapsedMs = 0;
  let userWaitMs = 0;
  for (const [turn, bound] of orderedBounds) {
    const userWaitBeforeMs = previousEndMs
      ? Math.max(bound.startMs - previousEndMs, 0)
      : 0;
    const durationMs = Math.max(bound.endMs - bound.startMs, 1);
    turns.set(turn, {
      turn,
      startMs: bound.startMs,
      endMs: bound.endMs,
      durationMs,
      userWaitBeforeMs,
    });
    userWaitMs += userWaitBeforeMs;
    if (activeThroughMs === undefined) {
      activeElapsedMs += durationMs;
      activeThroughMs = bound.endMs;
    } else if (bound.endMs > activeThroughMs) {
      activeElapsedMs += bound.endMs - Math.max(bound.startMs, activeThroughMs);
      activeThroughMs = bound.endMs;
    }
    previousEndMs = Math.max(previousEndMs ?? bound.endMs, bound.endMs);
  }

  const first = orderedBounds[0][1];
  const last = orderedBounds[orderedBounds.length - 1][1];
  return {
    turns,
    activeElapsedMs,
    userWaitMs,
    sessionSpanMs: Math.max(last.endMs - first.startMs, 1),
  };
}

function sessionContextMetrics(
  summary: SessionSummary,
  requests: RequestRecord[]
): SessionContextMetrics {
  const usages = requests
    .map((request) => getUsage(request.response?.body))
    .filter((usage): usage is NonNullable<ReturnType<typeof getUsage>> =>
      Boolean(usage)
    );
  if (usages.length === 0) {
    return {
      inputTokens: summary.inputTokens,
      inputTokensCached: null,
      outputTokens: summary.outputTokens,
      prefixCacheHitRate: null,
    };
  }

  const inputTokens = usages.reduce(
    (total, usage) => total + usage.contextInput,
    0
  );
  const outputTokens = usages.reduce((total, usage) => total + usage.output, 0);
  const allCachedCountsAvailable = usages.every(
    (usage) => usage.cacheAvailable
  );
  const inputTokensCached = allCachedCountsAvailable
    ? usages.reduce((total, usage) => total + usage.cached, 0)
    : null;
  const allHitRatesAvailable = usages.every(
    (usage) => usage.prefixCacheHitRate !== null
  );
  const prefixCacheHitRate =
    inputTokens > 0 && allHitRatesAvailable
      ? usages.reduce(
          (total, usage) =>
            total + (usage.prefixCacheHitRate ?? 0) * usage.contextInput,
          0
        ) / inputTokens
      : null;

  return { inputTokens, inputTokensCached, outputTokens, prefixCacheHitRate };
}

function formatObservedDuration(window: ToolExecutionWindow) {
  if (!window.complete) return "Timing unavailable";
  if (window.approximate && window.durationMs === 0)
    return "~<1s observed window";
  return `${window.approximate ? "~" : ""}${formatDuration(window.durationMs)} observed window`;
}

function TraceGridRow({
  left,
  right,
  className = "",
}: {
  left: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`grid min-w-0 grid-cols-1 gap-x-5 xl:grid-cols-[minmax(0,3fr)_minmax(240px,2fr)] ${className}`}
    >
      <div className="min-w-0">{left}</div>
      <div className="relative hidden min-w-0 xl:block">{right}</div>
    </div>
  );
}

function WaterfallBar({
  range,
  startTimestamp,
  durationMs,
  kind,
  approximate = false,
  label,
}: {
  range: WaterfallRange;
  startTimestamp?: string;
  durationMs: number;
  kind: "model" | "tool" | "subagent";
  approximate?: boolean;
  label: string;
}) {
  const startMs = startTimestamp ? Date.parse(startTimestamp) : Number.NaN;
  if (!Number.isFinite(startMs)) return null;
  const left = Math.max(
    0,
    Math.min(100, ((startMs - range.startMs) / range.durationMs) * 100)
  );
  const rawWidth = (Math.max(durationMs, 0) / range.durationMs) * 100;
  const width = Math.max(0, Math.min(rawWidth, 100 - left));
  const color =
    kind === "tool"
      ? "bg-amber-400 border-amber-500"
      : kind === "subagent"
        ? "bg-violet-500 border-violet-600"
        : "bg-blue-500 border-blue-600";
  const stripeStyle =
    kind === "tool"
      ? {
          backgroundImage:
            "repeating-linear-gradient(135deg, rgba(255,255,255,.45) 0, rgba(255,255,255,.45) 4px, transparent 4px, transparent 8px)",
        }
      : undefined;
  const durationLabel =
    approximate && durationMs === 0
      ? "~<1s"
      : `${approximate ? "~" : ""}${formatDuration(durationMs)}`;
  const timingKind =
    kind === "tool"
      ? "Observed tool window"
      : kind === "subagent"
        ? "Measured subagent E2E"
        : "Measured model latency";
  const startLabel = new Date(startMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const tooltipPosition = left > 65 ? "right-0" : "left-0";

  return (
    <div
      className="relative mt-0.5 h-6 overflow-visible rounded-md border border-gray-200 bg-gray-50"
      style={{
        backgroundImage:
          "linear-gradient(to right, transparent 49.75%, #e5e7eb 50%, transparent 50.25%)",
      }}
    >
      <button
        type="button"
        data-waterfall-kind={kind}
        data-approximate={approximate ? "true" : "false"}
        aria-label={`${label}, ${timingKind}, ${durationLabel}, starts ${startLabel}${approximate ? ", approximate" : ""}`}
        className={`group absolute top-1 h-4 rounded-sm border outline-none hover:z-30 focus:z-30 focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-1 ${color}`}
        style={{
          left: `${left}%`,
          width: `${width}%`,
          minWidth: "3px",
          ...stripeStyle,
        }}
      >
        <div
          data-waterfall-tooltip={kind}
          className={`pointer-events-none absolute bottom-full z-30 mb-2 hidden w-max max-w-72 rounded-lg bg-gray-950 px-3 py-2 text-left text-[11px] normal-case tracking-normal text-white shadow-lg group-hover:block group-focus:block ${tooltipPosition}`}
        >
          <div className="max-w-64 truncate font-medium">{label}</div>
          <div className="mt-1 flex items-center gap-2 whitespace-nowrap text-gray-300">
            <span>{timingKind}</span>
            <span className="text-gray-600">·</span>
            <span className="font-medium tabular-nums text-white">
              Duration {durationLabel}
            </span>
          </div>
          <div className="mt-0.5 whitespace-nowrap text-gray-400">
            Start {startLabel}
            {approximate ? " · Approximate" : ""}
          </div>
        </div>
      </button>
    </div>
  );
}

function WaterfallAxis({
  range,
  turn,
  stepCount,
  maxTurnDurationMs,
  collapsed,
  onToggle,
}: {
  range: WaterfallRange;
  turn: number;
  stepCount: number;
  maxTurnDurationMs: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const durationPercent = Math.min(
    100,
    (range.durationMs / Math.max(maxTurnDurationMs, 1)) * 100
  );
  const durationPercentLabel = Number(durationPercent.toFixed(1)).toString();
  const longestTurn = durationPercent >= 99.95;

  return (
    <TraceGridRow
      className={`${collapsed ? "mb-1 pb-1" : "sticky top-0 z-[35] mb-3 bg-white pb-2 pt-1"} border-b border-gray-100`}
      left={
        <div
          data-turn-waterfall-axis={turn}
          className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-gray-500"
        >
          <button
            type="button"
            data-turn-toggle={turn}
            aria-expanded={!collapsed}
            aria-label={`${collapsed ? "Expand" : "Collapse"} Turn ${turn}`}
            onClick={({ currentTarget }) => {
              onToggle();
              if (!collapsed) {
                // A pinned toggle can move out of view when its steps disappear.
                requestAnimationFrame(() =>
                  currentTarget.scrollIntoView({ block: "nearest" })
                );
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 font-medium uppercase tracking-wide text-gray-500 transition hover:bg-gray-100 hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-900"
          >
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
            Turn {turn} · {formatDuration(range.durationMs)} ·{" "}
            {formatCount(stepCount, "step")}
          </button>
          <span
            data-turn-duration-comparison={turn}
            data-turn-duration-percent={durationPercentLabel}
            aria-label={`Turn ${turn} duration is ${durationPercentLabel}% of the longest turn`}
            className="inline-flex items-center gap-1.5 normal-case tracking-normal"
            title="Turn durations share one scale for direct comparison"
          >
            <span className="relative h-2 w-28 overflow-hidden rounded-full bg-gray-200">
              <span
                data-turn-duration-bar={turn}
                className="absolute inset-y-0 left-0 rounded-full bg-blue-500"
                style={{ width: `${durationPercent}%`, minWidth: "3px" }}
              />
            </span>
            <span
              className={
                longestTurn ? "font-medium text-blue-700" : "text-gray-400"
              }
            >
              {longestTurn
                ? "Longest turn"
                : `${durationPercentLabel}% of longest`}
            </span>
          </span>
          {!collapsed ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-4 rounded-sm bg-blue-500" />
                Measured model
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-4 rounded-sm bg-violet-500" />
                Measured subagent
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-4 rounded-sm border border-amber-500 bg-amber-300" />
                Observed tool window
              </span>
            </>
          ) : (
            <span className="text-gray-400">Details collapsed</span>
          )}
        </div>
      }
      right={
        collapsed ? null : (
          <div className="flex justify-between text-[10px] tabular-nums text-gray-400">
            <span>0s</span>
            <span>{formatDuration(range.durationMs / 2)}</span>
            <span>Turn E2E {formatDuration(range.durationMs)}</span>
          </div>
        )
      }
    />
  );
}

function SessionContextUsage({ metrics }: { metrics: SessionContextMetrics }) {
  const totalTokens = metrics.inputTokens + metrics.outputTokens;
  const cachedLabel =
    metrics.inputTokensCached === null
      ? "N/A"
      : metrics.inputTokensCached.toLocaleString();
  const hitRateLabel =
    metrics.prefixCacheHitRate === null
      ? "N/A"
      : `${(metrics.prefixCacheHitRate * 100).toFixed(2)}%`;

  return (
    <button
      type="button"
      data-testid="session-context-metrics"
      aria-label={`Context usage: input tokens ${metrics.inputTokens}, cached input tokens ${cachedLabel}, output tokens ${metrics.outputTokens}, prefix cache hit rate ${hitRateLabel}`}
      className="group relative inline-flex items-center gap-1 rounded-md outline-none hover:text-gray-800 focus:text-gray-800 focus-visible:ring-2 focus-visible:ring-gray-900 focus-visible:ring-offset-2"
    >
      <Zap className="h-3.5 w-3.5" />
      <span>{formatCompactNumber(totalTokens)} tokens</span>
      <span
        data-testid="session-context-tooltip"
        className="pointer-events-none absolute right-0 top-full z-40 mt-2 hidden w-64 rounded-lg bg-gray-950 px-3 py-3 text-left font-mono text-[11px] leading-5 text-white shadow-lg group-hover:block group-focus:block"
      >
        <span className="mb-1 block font-sans text-xs font-medium text-white">
          Context usage
        </span>
        <span className="flex justify-between gap-4 text-gray-300">
          <span>input_tokens:</span>
          <span className="tabular-nums text-white">
            {metrics.inputTokens.toLocaleString()}
          </span>
        </span>
        <span className="ml-3 flex justify-between gap-4 border-l border-gray-700 pl-2 text-gray-400">
          <span>input_tokens_cached:</span>
          <span className="tabular-nums text-white">{cachedLabel}</span>
        </span>
        <span className="flex justify-between gap-4 text-gray-300">
          <span>output_tokens:</span>
          <span className="tabular-nums text-white">
            {metrics.outputTokens.toLocaleString()}
          </span>
        </span>
        <span className="flex justify-between gap-4 text-gray-300">
          <span>prefix_cache_hit_rate:</span>
          <span className="tabular-nums text-white">{hitRateLabel}</span>
        </span>
      </span>
    </button>
  );
}

function SessionListItem({
  session,
  selected,
  onSelect,
  onPrefetch,
}: {
  session: SessionSummary;
  selected: boolean;
  onSelect: () => void;
  onPrefetch?: () => void;
}) {
  const style = statusStyle(session.status);
  const hoverTimer = useRef<number>();
  const cancelPrefetch = () => window.clearTimeout(hoverTimer.current);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  return (
    <button
      type="button"
      onClick={() => {
        cancelPrefetch();
        onSelect();
      }}
      onMouseEnter={() => {
        if (!onPrefetch || selected) return;
        cancelPrefetch();
        hoverTimer.current = window.setTimeout(onPrefetch, PREFETCH_HOVER_MS);
      }}
      onMouseLeave={cancelPrefetch}
      data-session-id={session.sessionId}
      className={`w-full border-b border-gray-200 px-4 py-4 text-left transition ${
        selected
          ? "bg-white shadow-[inset_3px_0_0_#2563eb]"
          : "bg-gray-50/50 hover:bg-white"
      }`}
      aria-current={selected ? "page" : undefined}
    >
      <div className="flex items-start gap-3">
        <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gray-100 text-gray-600">
          {session.children?.length ? (
            <GitBranch className="h-4 w-4" />
          ) : (
            <MessageSquareText className="h-4 w-4" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-sm font-medium leading-5 text-gray-900">
            {session.title}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
            <span>{formatCount(session.requestCount, "step")}</span>
            {session.children?.length ? (
              <span>{formatCount(session.children.length, "subagent")}</span>
            ) : null}
            <span>{relativeDate(session.lastTimestamp)}</span>
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[11px] text-gray-400">
              {session.sessionId}
            </span>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${style.dot}`}
              title={style.label}
            />
          </div>
        </div>
      </div>
    </button>
  );
}

function TimelineItem({
  icon,
  title,
  description,
  request,
  onOpenRequest,
  tone = "default",
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  request: RequestRecord;
  onOpenRequest: (request: RequestRecord) => void;
  tone?: "default" | "error" | "task";
}) {
  const toneClasses =
    tone === "error"
      ? "border-red-200 bg-red-50/60 hover:bg-red-50"
      : tone === "task"
        ? "border-blue-200 bg-blue-50/50 hover:bg-blue-50"
        : "border-transparent hover:border-gray-200 hover:bg-gray-50";

  return (
    <button
      type="button"
      onClick={() => onOpenRequest(request)}
      data-request-id={request.requestId}
      className={`group flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition ${toneClasses}`}
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center text-gray-500">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-sm font-medium text-gray-900">
            {title}
          </span>
          {description ? (
            <span className="truncate text-sm text-gray-500">
              — {description}
            </span>
          ) : null}
        </span>
      </span>
      <span className="hidden shrink-0 items-center gap-3 text-xs text-gray-400 sm:flex">
        <span
          className={`h-2 w-2 rounded-full ${request.response?.streamError ? "bg-red-500" : "bg-emerald-500"}`}
        />
        <ChevronRight className="h-4 w-4 transition group-hover:translate-x-0.5" />
      </span>
    </button>
  );
}

function AssistantTimelineItem({
  kind,
  text,
  request,
  tokenCount,
}: {
  kind: "reasoning" | "output";
  text: string;
  request: RequestRecord;
  tokenCount?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const reasoning = kind === "reasoning";
  const title = reasoning ? "Thinking" : "Output";

  return (
    <div
      data-assistant-message-kind={kind}
      data-request-id={request.requestId}
      data-expanded={expanded ? "true" : "false"}
      className={`overflow-hidden rounded-lg border transition ${
        expanded
          ? "border-gray-200 bg-white shadow-sm"
          : "border-transparent hover:border-gray-200 hover:bg-gray-50"
      }`}
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        className="group flex w-full items-center gap-3 px-3 py-2.5 text-left"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center text-gray-500">
          {reasoning ? (
            <Brain className="h-4 w-4" />
          ) : (
            <MessageSquareText className="h-4 w-4" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 text-sm font-medium text-gray-900">
              {title}
            </span>
            <span className="truncate text-sm text-gray-500">
              — {text.replace(/\s+/g, " ").slice(0, 160)}
            </span>
          </span>
        </span>
        <span className="hidden shrink-0 items-center gap-3 text-xs text-gray-400 sm:flex">
          {tokenCount !== undefined ? (
            <span>
              {formatCompactNumber(tokenCount)}{" "}
              {reasoning ? "reasoning" : "content"} tokens
            </span>
          ) : null}
          <span
            className={`h-2 w-2 rounded-full ${request.response?.streamError ? "bg-red-500" : "bg-emerald-500"}`}
          />
          <ChevronDown
            className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </span>
      </button>

      {expanded ? (
        <div className="border-t border-gray-200 px-4 pb-4 pt-3 sm:ml-11 sm:mr-3">
          <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
            {reasoning ? "Reasoning content" : "Model output"}
          </div>
          <div className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm leading-6 text-gray-700 scrollbar-custom">
            {text}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function UserWaitTimelineItem({ durationMs }: { durationMs: number }) {
  return (
    <div
      data-user-wait-ms={Math.round(durationMs)}
      className="flex min-h-8 items-center gap-2 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-1.5 text-xs text-gray-500"
      title="Time after the previous turn ended and before the next user prompt; excluded from active E2E"
    >
      <Clock3 className="h-3.5 w-3.5" />
      <span className="font-medium text-gray-700">
        User wait {formatDuration(durationMs)}
      </span>
      <span>· excluded from Active E2E</span>
    </div>
  );
}

function UserPromptTimelineItem({
  event,
  label,
}: {
  event: UserPromptEvent;
  label: string;
}) {
  const [copied, setCopied] = useState(false);

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(event.prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch (error) {
      console.error("Failed to copy prompt:", error);
    }
  };

  return (
    <div
      data-user-prompt-turn={event.turn}
      className="rounded-xl border border-blue-200 bg-blue-50/60 px-4 py-3"
    >
      <div className="mb-1 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-blue-700">
          <FileText className="h-3.5 w-3.5" />
          {label} · Turn {event.turn}
        </div>
        <button
          type="button"
          onClick={copyPrompt}
          data-testid="copy-session-turn-prompt"
          title={`Copy ${label}`}
          aria-label={`Copy ${label} for turn ${event.turn}`}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-gray-500 transition hover:bg-white hover:text-gray-800"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-600" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-700">
        {event.prompt}
      </p>
    </div>
  );
}

function ToolTimelineItem({
  icon,
  call,
  result,
  request,
  delegatedSession,
  onOpenRequest,
  waterfallRange,
}: {
  icon: React.ReactNode;
  call: TimelineToolCall;
  result?: TimelineToolResult;
  request: RequestRecord;
  delegatedSession?: SessionDetail;
  onOpenRequest: (request: RequestRecord) => void;
  waterfallRange: WaterfallRange;
}) {
  const [expanded, setExpanded] = useState(false);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const task = call.name === "task";
  const delegatedStatus = delegatedSession?.summary.status;
  const resultDot =
    delegatedStatus === "error" ||
    delegatedStatus === "interrupted" ||
    result?.isError
      ? "bg-red-500"
      : delegatedStatus === "completed" || result
        ? "bg-emerald-500"
        : delegatedSession
          ? "bg-amber-400"
          : "bg-gray-300";

  return (
    <div
      data-tool-call-id={call.id || `${request.requestId}:${call.name}`}
      data-expanded={expanded ? "true" : "false"}
      className={`overflow-hidden rounded-lg border transition ${
        expanded
          ? task
            ? "border-blue-200 bg-blue-50/30"
            : "border-gray-200 bg-white shadow-sm"
          : task
            ? "border-blue-200 bg-blue-50/50 hover:bg-blue-50"
            : "border-transparent hover:border-gray-200 hover:bg-gray-50"
      }`}
    >
      <button
        type="button"
        onClick={() => setExpanded((current) => !current)}
        aria-expanded={expanded}
        className="group flex w-full items-center gap-3 px-3 py-2.5 text-left"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center text-gray-500">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 text-sm font-medium text-gray-900">
              {call.name}
            </span>
            <span className="truncate text-sm text-gray-500">
              — {summarizeArguments(call)}
            </span>
          </span>
        </span>
        <span className="hidden shrink-0 items-center gap-3 text-xs text-gray-400 sm:flex">
          <span className={`h-2 w-2 rounded-full ${resultDot}`} />
          <ChevronDown
            className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </span>
      </button>

      {expanded ? (
        <div className="border-t border-gray-200 px-4 pb-4 pt-3 sm:ml-11 sm:mr-3">
          <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
            Input
          </div>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-gray-200 bg-gray-50 p-4 font-mono text-xs leading-5 text-gray-700 scrollbar-custom">
            {formatPayload(call.arguments)}
          </pre>

          <div className="mt-3 overflow-hidden rounded-lg border border-gray-200 bg-white">
            <button
              type="button"
              onClick={() => setOutputExpanded((current) => !current)}
              aria-expanded={outputExpanded}
              className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-gray-600 hover:bg-gray-50"
            >
              <ChevronRight
                className={`h-4 w-4 transition-transform ${outputExpanded ? "rotate-90" : ""}`}
              />
              <span className="font-medium">Output</span>
              <span className={`h-2 w-2 rounded-full ${resultDot}`} />
              {!result ? (
                <span className="text-xs text-gray-400">not captured</span>
              ) : null}
            </button>
            {outputExpanded ? (
              <pre
                className={`max-h-80 overflow-auto whitespace-pre-wrap break-words border-t p-4 font-mono text-xs leading-5 scrollbar-custom ${
                  result?.isError
                    ? "border-red-100 bg-red-50 text-red-700"
                    : "border-gray-200 bg-gray-50 text-gray-700"
                }`}
              >
                {formatPayload(result?.content)}
              </pre>
            ) : null}
          </div>

          {task && delegatedSession ? (
            <div className="mt-4">
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
                Delegated subagent
              </div>
              <SessionTimeline
                detail={delegatedSession}
                onOpenRequest={onOpenRequest}
                child
                waterfallRange={waterfallRange}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const SessionTimeline = memo(function SessionTimeline({
  detail,
  onOpenRequest,
  child = false,
  waterfallRange,
}: {
  detail: SessionDetail;
  onOpenRequest: (request: RequestRecord) => void;
  child?: boolean;
  waterfallRange?: WaterfallRange;
}) {
  const promptTimeline = buildUserPromptTimeline(detail.requests);
  const leadingPrompt =
    promptTimeline.initialHistory[0]?.kind === "prompt"
      ? promptTimeline.initialHistory[0].event
      : undefined;
  const prompt = leadingPrompt?.prompt ?? "";
  const [promptCopied, setPromptCopied] = useState(false);
  const summary = detail.summary;
  const [collapsedTurnsBySession, setCollapsedTurnsBySession] = useState<
    Map<string, Set<number>>
  >(() => new Map());
  const collapsedTurns =
    collapsedTurnsBySession.get(summary.sessionId) ?? new Set<number>();
  const style = statusStyle(summary.status);
  const contextMetrics = sessionContextMetrics(summary, detail.requests);
  const results = toolResults(detail.requests);
  const firstRequest = detail.requests[0];
  const instructionSnapshots = detail.requests.map((request) =>
    getSystemInstructions(request.body)
  );
  const history = preCapturedHistory(
    detail.requests,
    promptTimeline.initialHistory
  ).filter((item) => item.kind !== "prompt" || item.event !== leadingPrompt);
  const preCapturedTools = history.filter((item) => item.kind === "tool");
  const childByTaskCall = new Map(
    (detail.children ?? [])
      .filter((childDetail) => Boolean(childDetail.summary.taskCallId))
      .map((childDetail) => [
        childDetail.summary.taskCallId as string,
        childDetail,
      ])
  );
  const promptLabel = child ? "Task prompt" : "User Prompt";
  const timingMetrics = sessionTimingMetrics(detail, promptTimeline);
  const firstRequestStartMs = firstRequest
    ? Date.parse(firstRequest.timestamp)
    : Number.NaN;
  const preCapturedRange = waterfallRange ??
    timingMetrics.turns.get(1) ?? {
      startMs: Number.isFinite(firstRequestStartMs) ? firstRequestStartMs : 0,
      durationMs: Math.max(
        firstRequest?.response?.responseTime ?? summary.elapsedTimeMs,
        1
      ),
    };
  const maxTurnDurationMs = Math.max(
    ...[...timingMetrics.turns.values()].map((turn) => turn.durationMs),
    1
  );
  const turnSteps = new Map<number, { startIndex: number; count: number }>();
  for (const [index, request] of detail.requests.entries()) {
    const turn = promptTimeline.turnByRequest.get(request.requestId) ?? 1;
    const steps = turnSteps.get(turn);
    if (steps) steps.count += 1;
    else turnSteps.set(turn, { startIndex: index, count: 1 });
  }
  const windowsByRequest = new Map(
    (detail.toolWindows ?? []).map((window) => [window.requestId, window])
  );
  const measuredSpans = [
    ...detail.requests.map((request) => ({
      kind: "model" as const,
      id: request.requestId,
      durationMs: request.response?.responseTime ?? 0,
    })),
    ...(detail.children ?? []).map((childDetail) => ({
      kind: "subagent" as const,
      id: childDetail.summary.sessionId,
      durationMs: childDetail.summary.elapsedTimeMs,
    })),
  ];
  const longestMeasured = measuredSpans.reduce<
    (typeof measuredSpans)[number] | undefined
  >(
    (longest, span) =>
      !longest || span.durationMs > longest.durationMs ? span : longest,
    undefined
  );
  const longestToolWindow = (detail.toolWindows ?? [])
    .filter((window) => window.complete)
    .reduce<ToolExecutionWindow | undefined>(
      (longest, window) =>
        !longest || window.durationMs > longest.durationMs ? window : longest,
      undefined
    );

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setPromptCopied(true);
      window.setTimeout(() => setPromptCopied(false), 2_000);
    } catch (error) {
      console.error("Failed to copy prompt:", error);
    }
  };

  const toggleTurn = (turn: number) => {
    setCollapsedTurnsBySession((current) => {
      const next = new Map(current);
      const sessionTurns = new Set(next.get(summary.sessionId) ?? []);
      if (sessionTurns.has(turn)) sessionTurns.delete(turn);
      else sessionTurns.add(turn);
      next.set(summary.sessionId, sessionTurns);
      return next;
    });
  };

  return (
    <section
      data-session-timeline-id={summary.sessionId}
      className={child ? "rounded-xl border border-gray-200 bg-white" : ""}
    >
      <div
        className={`flex flex-col gap-3 ${child ? "border-b border-gray-200 px-5 py-4" : "pb-5"} sm:flex-row sm:items-center sm:justify-between`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${child ? "bg-blue-50 text-blue-600" : "bg-gray-900 text-white"}`}
          >
            <Bot className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-base font-semibold text-gray-900">
                {child ? summary.agentName || "Subagent" : "Root Agent"}
              </h3>
              <span className="text-sm text-gray-500">
                {modelLabel(summary.model)}
              </span>
              {child ? (
                <span className="text-sm text-gray-500">
                  {summary.taskDescription}
                </span>
              ) : null}
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${style.className}`}
              >
                {style.label}
              </span>
            </div>
            <p className="mt-0.5 truncate font-mono text-xs text-gray-400">
              {summary.sessionId}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-gray-500">
          <span>{formatCount(summary.toolCallCount, "tool call")}</span>
          <span>{formatCount(summary.requestCount, "step")}</span>
          <SessionContextUsage metrics={contextMetrics} />
          <span
            className="inline-flex items-center gap-1"
            title="Agent-active wall-clock time across turns; excludes time waiting for the next user prompt"
          >
            <Timer className="h-3.5 w-3.5" />
            Active E2E {formatDuration(timingMetrics.activeElapsedMs)}
          </span>
          {timingMetrics.userWaitMs > 0 ? (
            <span
              className="inline-flex items-center gap-1"
              title="Time between a completed turn and the next user prompt"
            >
              <Clock3 className="h-3.5 w-3.5" />
              User wait {formatDuration(timingMetrics.userWaitMs)}
            </span>
          ) : null}
          <span
            className="inline-flex items-center gap-1"
            title="Full session wall-clock span, including user wait"
          >
            <Clock3 className="h-3.5 w-3.5" />
            Span {formatDuration(timingMetrics.sessionSpanMs)}
          </span>
        </div>
      </div>

      <div className={child ? "px-5 py-5" : ""}>
        {instructionSnapshots[0]?.length ? (
          <div className="mb-4">
            <SystemInstructions
              instructions={instructionSnapshots[0]}
              context="First captured model call"
            />
          </div>
        ) : null}
        {prompt ? (
          <div className="mb-4 rounded-xl border border-gray-200 bg-stone-50 px-4 py-3">
            <div className="mb-1 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-gray-500">
                <FileText className="h-3.5 w-3.5" />
                {promptLabel}
              </div>
              <button
                type="button"
                onClick={copyPrompt}
                data-testid="copy-session-prompt"
                title={`Copy ${promptLabel}`}
                aria-label={`Copy ${promptLabel}`}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-gray-500 transition hover:bg-white hover:text-gray-800"
              >
                {promptCopied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{promptCopied ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <p className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-700">
              {prompt}
            </p>
          </div>
        ) : null}

        <div className="relative space-y-1 pl-5 before:absolute before:bottom-2 before:left-[7px] before:top-2 before:w-px before:bg-gray-200">
          {firstRequest && history.length > 0 ? (
            <div
              data-testid="pre-captured-tool-calls"
              className="relative pb-3"
            >
              <div className="absolute -left-5 top-3 h-3.5 w-3.5 rounded-full border-2 border-white bg-amber-400 ring-1 ring-amber-200" />
              <TraceGridRow
                className="mb-1"
                left={
                  <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs">
                    <Clock3 className="h-3.5 w-3.5 text-amber-700" />
                    <span className="font-medium text-gray-800">
                      Before first captured model call
                    </span>
                    <span className="text-gray-500">
                      {formatCount(preCapturedTools.length, "tool call")} ·
                      Reconstructed from request history · Timing unavailable
                    </span>
                  </div>
                }
                right={
                  <div className="pt-2 text-center text-[11px] text-gray-400">
                    Timing unavailable
                  </div>
                }
              />
              <div className="space-y-1">
                {history.map((item, itemIndex) => {
                  if (item.kind === "prompt") {
                    return (
                      <TraceGridRow
                        key={`history-prompt-${itemIndex}`}
                        left={
                          <UserPromptTimelineItem
                            event={item.event}
                            label={promptLabel}
                          />
                        }
                      />
                    );
                  }
                  const tool = item.call;
                  return (
                    <TraceGridRow
                      key={tool.id || `pre-captured-${tool.name}-${itemIndex}`}
                      left={
                        <ToolTimelineItem
                          icon={
                            tool.name === "task" ? (
                              <GitBranch className="h-4 w-4" />
                            ) : (
                              <Wrench className="h-4 w-4" />
                            )
                          }
                          call={tool}
                          result={tool.id ? results.get(tool.id) : undefined}
                          request={firstRequest}
                          delegatedSession={
                            tool.id ? childByTaskCall.get(tool.id) : undefined
                          }
                          onOpenRequest={onOpenRequest}
                          waterfallRange={preCapturedRange}
                        />
                      }
                    />
                  );
                })}
              </div>
            </div>
          ) : null}
          {[...turnSteps].map(([turn, { startIndex, count }]) => {
            const turnCollapsed = collapsedTurns.has(turn);
            const turnTiming = timingMetrics.turns.get(turn);
            const requests = detail.requests.slice(
              startIndex,
              startIndex + (turnCollapsed ? 1 : count)
            );
            return (
              <div key={turn}>
                {requests.map((rawRequest, stepIndex) => {
                  const index = startIndex + stepIndex;
                  const beginsTurn = stepIndex === 0;
                  const request = {
                    ...rawRequest,
                    id: rawRequest.id || rawRequest.requestId,
                  };
                  const response = normalizeAssistantResponse(
                    request.response?.body,
                    request.endpoint
                  );
                  const text = response.output;
                  const reasoning = response.reasoning;
                  const tools = responseToolCalls(request);
                  const usage = getUsage(request.response?.body);
                  const toolWindow =
                    windowsByRequest.get(request.requestId) ??
                    (tools.length
                      ? {
                          requestId: request.requestId,
                          toolNames: tools.map((tool) => tool.name),
                          durationMs: 0,
                          approximate: true,
                          complete: false,
                        }
                      : undefined);
                  const instructionsChanged =
                    index > 0 &&
                    JSON.stringify(instructionSnapshots[index]) !==
                      JSON.stringify(instructionSnapshots[index - 1]);
                  const requestStartMs = Date.parse(request.timestamp);
                  const requestRange = waterfallRange ??
                    turnTiming ?? {
                      startMs: Number.isFinite(requestStartMs)
                        ? requestStartMs
                        : 0,
                      durationMs: Math.max(
                        request.response?.responseTime ?? summary.elapsedTimeMs,
                        1
                      ),
                    };
                  const isTurnOutput =
                    Boolean(text) &&
                    tools.length === 0 &&
                    !request.response?.streamError &&
                    stepIndex === count - 1;
                  const outputLabel = isTurnOutput
                    ? turn === promptTimeline.turnCount
                      ? "Final Output"
                      : `Turn ${turn} Output`
                    : "";
                  const stepLabel = `Step ${index + 1}${outputLabel ? ` · ${outputLabel}` : ""} · Model: ${request.routedModel || request.body?.model || "Unknown"}`;
                  const promptEvents =
                    promptTimeline.followUpsByRequest.get(request.requestId) ??
                    [];
                  const delegatedSpans = tools
                    .map((tool) =>
                      tool.id ? childByTaskCall.get(tool.id) : undefined
                    )
                    .filter((delegated): delegated is SessionDetail =>
                      Boolean(delegated)
                    );
                  return (
                    <Fragment key={request.requestId}>
                      {!waterfallRange &&
                      beginsTurn &&
                      turnTiming &&
                      turnTiming.userWaitBeforeMs > 0 ? (
                        <div className="relative pb-3">
                          <div className="absolute -left-5 top-3 h-3.5 w-3.5 rounded-full border-2 border-white bg-gray-400 ring-1 ring-gray-200" />
                          <TraceGridRow
                            left={
                              <UserWaitTimelineItem
                                durationMs={turnTiming.userWaitBeforeMs}
                              />
                            }
                          />
                        </div>
                      ) : null}
                      {promptEvents.map((event) => (
                        <div
                          key={`${request.requestId}:prompt:${event.turn}`}
                          className="relative pb-3"
                        >
                          <div className="absolute -left-5 top-3 h-3.5 w-3.5 rounded-full border-2 border-white bg-blue-500 ring-1 ring-blue-200" />
                          <TraceGridRow
                            left={
                              <UserPromptTimelineItem
                                event={event}
                                label={promptLabel}
                              />
                            }
                          />
                        </div>
                      ))}
                      {instructionsChanged ? (
                        <div className="mb-3">
                          <SystemInstructions
                            key={request.requestId}
                            instructions={instructionSnapshots[index]}
                            context={`Changed · Step ${index + 1}`}
                            showEmpty
                          />
                        </div>
                      ) : null}
                      {!waterfallRange && beginsTurn && turnTiming ? (
                        <WaterfallAxis
                          range={turnTiming}
                          turn={turn}
                          stepCount={count}
                          maxTurnDurationMs={maxTurnDurationMs}
                          collapsed={turnCollapsed}
                          onToggle={() => toggleTurn(turn)}
                        />
                      ) : null}
                      <div
                        data-turn-content={turn}
                        className={turnCollapsed ? "hidden" : "relative"}
                      >
                        <div className="absolute -left-5 top-3 h-3.5 w-3.5 rounded-full border-2 border-white bg-gray-300 ring-1 ring-gray-200" />
                        <TraceGridRow
                          className="mb-1.5"
                          left={
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 text-[11px] tracking-wide text-gray-400">
                              <span className="flex flex-wrap items-center gap-2">
                                <span>{stepLabel}</span>
                                {longestMeasured?.kind === "model" &&
                                longestMeasured.id === request.requestId ? (
                                  <span className="rounded-full bg-blue-50 px-2 py-0.5 font-medium text-blue-700">
                                    Longest measured span
                                  </span>
                                ) : null}
                              </span>
                              <span className="flex flex-wrap items-center justify-end gap-3">
                                {usage ? (
                                  <span>
                                    {formatCompactNumber(usage.output)} output
                                    tokens
                                  </span>
                                ) : null}
                                {request.response?.responseTime !==
                                undefined ? (
                                  <span>
                                    {formatDuration(
                                      request.response.responseTime
                                    )}{" "}
                                    model latency
                                  </span>
                                ) : null}
                                <span>
                                  {new Date(
                                    request.timestamp
                                  ).toLocaleTimeString()}
                                </span>
                              </span>
                            </div>
                          }
                          right={
                            request.response?.responseTime !== undefined ? (
                              <WaterfallBar
                                range={requestRange}
                                startTimestamp={request.timestamp}
                                durationMs={request.response.responseTime}
                                kind="model"
                                approximate={
                                  !timestampHasSubsecondPrecision(
                                    request.timestamp
                                  )
                                }
                                label={stepLabel}
                              />
                            ) : null
                          }
                        />
                      </div>
                      <div
                        data-turn-content={turn}
                        className={turnCollapsed ? "hidden" : "space-y-1 pb-3"}
                      >
                        {reasoning ? (
                          <TraceGridRow
                            left={
                              <AssistantTimelineItem
                                kind="reasoning"
                                text={reasoning}
                                request={request}
                                tokenCount={response.reasoningTokens}
                              />
                            }
                          />
                        ) : null}
                        {text ? (
                          <TraceGridRow
                            left={
                              <AssistantTimelineItem
                                kind="output"
                                text={text}
                                request={request}
                                tokenCount={response.contentTokens}
                              />
                            }
                          />
                        ) : null}
                        {toolWindow ? (
                          <TraceGridRow
                            left={
                              <div
                                data-tool-window-request-id={request.requestId}
                                className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs"
                                title="Inferred from model response completion to the next LLM request containing all matching tool results"
                              >
                                <Wrench className="h-3.5 w-3.5 text-amber-700" />
                                <span className="font-medium text-gray-800">
                                  {tools.length === 1
                                    ? `Tool: ${tools[0].name}`
                                    : `Tool batch · ${tools.map((tool) => tool.name).join(", ")}`}
                                </span>
                                <span className="text-gray-500">
                                  {formatObservedDuration(toolWindow)}
                                </span>
                                {longestToolWindow?.requestId ===
                                request.requestId ? (
                                  <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                                    Longest observed tool window
                                  </span>
                                ) : null}
                              </div>
                            }
                            right={
                              toolWindow.complete ? (
                                <WaterfallBar
                                  range={requestRange}
                                  startTimestamp={toolWindow.startTimestamp}
                                  durationMs={toolWindow.durationMs}
                                  kind="tool"
                                  approximate={toolWindow.approximate}
                                  label={`${tools.length === 1 ? `Tool: ${tools[0].name}` : "Tool batch"} · ${formatObservedDuration(toolWindow)}`}
                                />
                              ) : (
                                <div className="pt-2 text-center text-[11px] text-gray-400">
                                  Timing unavailable
                                </div>
                              )
                            }
                          />
                        ) : null}
                        {delegatedSpans.map((delegated) => (
                          <TraceGridRow
                            key={`subagent-span-${delegated.summary.sessionId}`}
                            left={
                              <div className="ml-5 flex min-h-8 flex-wrap items-center gap-2 rounded-lg border border-violet-100 bg-violet-50/60 px-3 py-1.5 text-xs text-gray-600">
                                <GitBranch className="h-3.5 w-3.5 text-violet-600" />
                                <span className="font-medium text-gray-800">
                                  Subagent:{" "}
                                  {delegated.summary.agentName ||
                                    delegated.summary.title}
                                </span>
                                <span>
                                  {formatDuration(
                                    delegated.summary.elapsedTimeMs
                                  )}{" "}
                                  measured E2E
                                </span>
                                {longestMeasured?.kind === "subagent" &&
                                longestMeasured.id ===
                                  delegated.summary.sessionId ? (
                                  <span className="rounded-full bg-violet-100 px-2 py-0.5 font-medium text-violet-700">
                                    Longest measured span
                                  </span>
                                ) : null}
                              </div>
                            }
                            right={
                              <WaterfallBar
                                range={requestRange}
                                startTimestamp={
                                  delegated.summary.firstTimestamp
                                }
                                durationMs={delegated.summary.elapsedTimeMs}
                                kind="subagent"
                                approximate={
                                  !timestampHasSubsecondPrecision(
                                    delegated.summary.firstTimestamp
                                  )
                                }
                                label={`Subagent: ${delegated.summary.agentName || delegated.summary.title} · ${formatDuration(delegated.summary.elapsedTimeMs)} measured E2E`}
                              />
                            }
                          />
                        ))}
                        {tools.map((tool, toolIndex) => (
                          <TraceGridRow
                            key={tool.id || `${tool.name}-${toolIndex}`}
                            left={
                              <ToolTimelineItem
                                icon={
                                  tool.name === "task" ? (
                                    <GitBranch className="h-4 w-4" />
                                  ) : (
                                    <Wrench className="h-4 w-4" />
                                  )
                                }
                                call={tool}
                                result={
                                  tool.id ? results.get(tool.id) : undefined
                                }
                                request={request}
                                delegatedSession={
                                  tool.id
                                    ? childByTaskCall.get(tool.id)
                                    : undefined
                                }
                                onOpenRequest={onOpenRequest}
                                waterfallRange={requestRange}
                              />
                            }
                          />
                        ))}
                        {request.response?.streamError ? (
                          <TraceGridRow
                            left={
                              <TimelineItem
                                icon={
                                  <XCircle className="h-4 w-4 text-red-500" />
                                }
                                title="Response interrupted"
                                description={request.response.streamError}
                                request={request}
                                onOpenRequest={onOpenRequest}
                                tone="error"
                              />
                            }
                          />
                        ) : null}
                        {!reasoning &&
                        !text &&
                        tools.length === 0 &&
                        !request.response?.streamError ? (
                          <TraceGridRow
                            left={
                              <TimelineItem
                                icon={<CheckCircle2 className="h-4 w-4" />}
                                title="Response captured"
                                request={request}
                                onOpenRequest={onOpenRequest}
                              />
                            }
                          />
                        ) : null}
                      </div>
                    </Fragment>
                  );
                })}
              </div>
            );
          })}
        </div>

        {(detail.children ?? []).some(
          (childDetail) => !childDetail.summary.taskCallId
        ) ? (
          <div className="mt-4 space-y-3">
            <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
              Subagent threads
            </div>
            {(detail.children ?? [])
              .filter((childDetail) => !childDetail.summary.taskCallId)
              .map((childDetail) => (
                <SessionTimeline
                  key={childDetail.summary.sessionId}
                  detail={childDetail}
                  onOpenRequest={onOpenRequest}
                  child
                />
              ))}
          </div>
        ) : null}

        {summary.resultMessage ? (
          <div
            className={`mt-2 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm ${summary.status === "error" ? "border-red-200 bg-red-50 text-red-700" : "border-emerald-200 bg-emerald-50 text-emerald-700"}`}
          >
            {summary.status === "error" ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <span>{summary.resultMessage}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
});

export default function SessionView({
  sessions,
  total,
  selectedSessionId,
  detail,
  isLoadingList,
  isLoadingDetail,
  listError,
  detailError,
  onSelectSession,
  onPrefetchSession,
  onLoadMore,
  onOpenRequest,
}: SessionViewProps) {
  return (
    <div
      data-testid="session-view"
      className="min-h-[720px] w-full overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm lg:h-[calc(100dvh-22rem)] lg:min-h-[560px]"
    >
      <div className="grid min-h-[720px] grid-cols-1 lg:h-full lg:min-h-0 lg:grid-cols-[clamp(330px,20vw,440px)_minmax(0,1fr)]">
        <aside
          data-testid="session-sidebar"
          className="border-b border-gray-200 bg-gray-50/70 lg:flex lg:min-h-0 lg:flex-col lg:border-b-0 lg:border-r"
        >
          <div className="flex h-16 shrink-0 items-center justify-between border-b border-gray-200 px-4">
            <div>
              <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-900">
                Sessions
              </h2>
              <p className="mt-0.5 text-xs text-gray-400">
                {listError && !sessions.length
                  ? "Unavailable"
                  : `${total} captured conversations`}
              </p>
            </div>
            {isLoadingList ? (
              <Loader2 className="h-4 w-4 animate-spin text-gray-400" />
            ) : null}
          </div>
          <div className="max-h-[654px] overflow-y-auto scrollbar-custom lg:min-h-0 lg:max-h-none lg:flex-1">
            {sessions.length ? (
              sessions.map((session) => (
                <SessionListItem
                  key={session.sessionId}
                  session={session}
                  selected={selectedSessionId === session.sessionId}
                  onSelect={() => onSelectSession(session.sessionId)}
                  onPrefetch={() => onPrefetchSession?.(session.sessionId)}
                />
              ))
            ) : (
              <div className="px-6 py-16 text-center text-sm text-gray-400">
                {listError
                  ? "Sessions could not be loaded"
                  : "No sessions found"}
              </div>
            )}
          </div>
          {onLoadMore && sessions.length < total && (
            <button
              type="button"
              disabled={isLoadingList}
              onClick={onLoadMore}
              className="border-t border-gray-200 px-4 py-3 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:text-gray-400"
            >
              Load more sessions
            </button>
          )}
        </aside>

        <div
          data-testid="session-detail-pane"
          className="min-w-0 bg-white lg:min-h-0"
        >
          {isLoadingDetail ? (
            <div className="flex min-h-[720px] items-center justify-center text-gray-400 lg:h-full lg:min-h-0">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading session…
            </div>
          ) : detail ? (
            <div
              // Remount per session so scroll and expansion state reset.
              key={detail.summary.sessionId}
              className="flex max-h-[720px] flex-col lg:h-full lg:max-h-none"
            >
              <header className="shrink-0 border-b border-gray-200 bg-white px-6 py-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <h1 className="truncate text-xl font-semibold text-gray-900">
                      {detail.summary.title}
                    </h1>
                    <p className="mt-1 text-sm text-gray-500">
                      {new Date(detail.summary.firstTimestamp).toLocaleString()}{" "}
                      ·{" "}
                      {formatCount(
                        detail.summary.children?.length ??
                          detail.children?.length ??
                          0,
                        "subagent"
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-500">
                    <Clock3 className="h-4 w-4" />
                    Last activity {relativeDate(detail.summary.lastTimestamp)}
                  </div>
                </div>
              </header>
              {detailError ? (
                <div className="shrink-0 px-6 pt-4">
                  <ErrorNotice
                    title="Could not refresh this session"
                    message={`${detailError} Showing the last loaded timeline.`}
                    onRetry={() => onSelectSession(detail.summary.sessionId)}
                  />
                </div>
              ) : null}
              <div className="isolate min-h-0 flex-1 overflow-y-auto scrollbar-custom">
                <div className="px-6 py-6">
                  <SessionTimeline
                    detail={detail}
                    onOpenRequest={onOpenRequest}
                  />
                </div>
              </div>
            </div>
          ) : detailError && selectedSessionId ? (
            <div className="p-6">
              <ErrorNotice
                title="Could not load this session"
                message={detailError}
                onRetry={() => onSelectSession(selectedSessionId)}
              />
            </div>
          ) : (
            <div className="flex min-h-[720px] flex-col items-center justify-center text-gray-400 lg:h-full lg:min-h-0">
              <MessageSquareText className="mb-3 h-8 w-8" />
              Select a session to inspect its timeline
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
