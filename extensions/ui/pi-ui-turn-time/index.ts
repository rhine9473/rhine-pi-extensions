/**
 * Close each finished request with a clean hairline divider and elapsed time,
 * rendered under the final message. The entry is TUI-only: it is never sent to
 * the model.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type TurnOutcome = "completed" | "aborted" | "error";

interface TurnTimeData {
  ms: number;
  outcome?: TurnOutcome;
}

/** Sub-second requests are noise, not information. */
const MIN_REPORTED_MS = 1_000;

export function formatTurnDuration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m${(seconds % 60).toString().padStart(2, "0")}s`;
  }
  return `${Math.floor(minutes / 60)}h${(minutes % 60).toString().padStart(2, "0")}m`;
}

export function renderTurnTimeLine(data: TurnTimeData | undefined, width: number, theme: Theme): string {
  const ms = data?.ms;
  const duration = ms === undefined ? "?" : formatTurnDuration(ms);
  const outcome: TurnOutcome = data?.outcome ?? "completed";
  const pad = " ";
  const innerWidth = Math.max(12, width - 2);

  let badge: string;
  if (outcome === "aborted") {
    badge = ` ${theme.fg("muted", "■")} ${theme.fg("dim", `已中止 · ${duration}`)} `;
  } else if (outcome === "error") {
    badge = ` ${theme.fg("error", "✕")} ${theme.fg("dim", `出错 · ${duration}`)} `;
  } else {
    badge = ` ${theme.fg("success", "✓")} ${theme.fg("dim", `耗时 ${duration}`)} `;
  }

  const lead = theme.fg("borderMuted", "──");
  const restCount = Math.max(0, innerWidth - 2 - visibleWidth(badge));
  const tail = restCount > 0 ? theme.fg("borderMuted", "─".repeat(restCount)) : "";
  return truncateToWidth(`${pad}${lead}${badge}${tail}`, Math.max(1, width), "");
}

function lastAssistantStopReasonFromMessages(messages: readonly unknown[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; stopReason?: unknown } | undefined;
    if (msg?.role === "assistant" && typeof msg.stopReason === "string") {
      return msg.stopReason;
    }
  }
  return undefined;
}

function lastAssistantStopReasonFromBranch(ctx: ExtensionContext | undefined): string | undefined {
  const branch = ctx?.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: unknown; message?: { role?: unknown; stopReason?: unknown } } | undefined;
    if (entry?.type === "message" && entry.message?.role === "assistant" && typeof entry.message.stopReason === "string") {
      return entry.message.stopReason;
    }
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  // Measured from the first agent run to the settle that ends the request, so
  // retries, auto-compaction, and queued continuations are all included.
  let startedAt: number | undefined;
  let lastStopReason: string | undefined;

  pi.registerEntryRenderer<TurnTimeData>(
    "turn-time",
    (entry, _options, theme) => {
      return {
        render(width: number) {
          return [renderTurnTimeLine(entry.data, width, theme)];
        },
        invalidate() {},
      };
    },
  );

  pi.on("agent_start", () => {
    if (startedAt === undefined) {
      startedAt = Date.now();
      lastStopReason = undefined;
    }
  });

  pi.on("agent_end", (event) => {
    const reason = lastAssistantStopReasonFromMessages((event as { messages?: readonly unknown[] })?.messages);
    if (reason) lastStopReason = reason;
  });

  pi.on("agent_settled", (event, ctx) => {
    if (startedAt === undefined) return;
    const ms = Date.now() - startedAt;
    const stopReason = lastStopReason ?? lastAssistantStopReasonFromBranch(ctx);
    startedAt = undefined;
    lastStopReason = undefined;
    if (ms < MIN_REPORTED_MS) return;

    const aborted = Boolean((event as { aborted?: boolean })?.aborted);
    const outcome: TurnOutcome =
      aborted || stopReason === "aborted"
        ? "aborted"
        : stopReason === "error"
          ? "error"
          : "completed";
    pi.appendEntry<TurnTimeData>("turn-time", { ms, outcome });
  });

  pi.on("session_shutdown", () => {
    startedAt = undefined;
    lastStopReason = undefined;
  });
}
