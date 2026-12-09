/**
 * Automatically triggers Pi's native compaction for `agy-cli/*` models once
 * context reaches 450K tokens (configurable via `PI_AGY_COMPACT_THRESHOLD` or
 * `/agy-compact`), keeping compaction under Pi's control before `agy`'s own
 * backend auto-compaction (~550K) kicks in.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS = 450_000;
export const MIN_AGY_COMPACT_THRESHOLD_TOKENS = 50_000;

export function isAgyModel(model?: { provider?: string; id?: string }): boolean {
  if (!model) return false;
  if (typeof model.provider === "string" && model.provider.toLowerCase() === "agy-cli") {
    return true;
  }
  return typeof model.id === "string" && /^agy-cli\//i.test(model.id);
}

export function parseThresholdTokens(raw: string): number | null {
  const cleaned = raw.trim().replace(/[,_\s]+/g, "");
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(cleaned);
  if (!match) return null;

  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;

  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const tokens = Math.round(value * multiplier);
  if (!Number.isSafeInteger(tokens) || tokens < MIN_AGY_COMPACT_THRESHOLD_TOKENS) {
    return null;
  }
  return tokens;
}

export function resolveInitialThreshold(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PI_AGY_COMPACT_THRESHOLD;
  if (!raw) return DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS;
  return parseThresholdTokens(raw) ?? DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS;
}

export function formatTokensShort(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return `${tokens}`;
}

export default function piToolAgyCompactExtension(pi: ExtensionAPI) {
  let enabled = true;
  let thresholdTokens = resolveInitialThreshold();
  let compacting = false;
  let lastAttemptedLeafId: string | null = null;

  const notify = (
    ctx: Pick<ExtensionContext, "hasUI" | "ui">,
    message: string,
    level: "info" | "warning" | "error" = "info",
  ) => {
    if (ctx.hasUI) {
      ctx.ui.notify(message, level);
    }
  };

  const resetTransientState = () => {
    compacting = false;
    lastAttemptedLeafId = null;
  };

  const runCompact = (
    ctx: ExtensionContext,
    options: { reasonText: string; leafId: string | null; customInstructions?: string },
  ) => {
    compacting = true;
    lastAttemptedLeafId = options.leafId;
    notify(ctx, options.reasonText, "info");
    try {
      ctx.compact({
        customInstructions: options.customInstructions,
        onComplete: () => {
          compacting = false;
          lastAttemptedLeafId = null;
          notify(ctx, "Pi 自动压缩完成", "info");
        },
        onError: (error) => {
          compacting = false;
          const msg = error instanceof Error ? error.message : String(error);
          if (msg === "Already compacted" || msg === "Compaction cancelled") {
            notify(ctx, `已跳过自动压缩：${msg}`, "info");
            return;
          }
          notify(ctx, `Pi 自动压缩失败：${msg}`, "error");
        },
      });
    } catch (error) {
      compacting = false;
      const msg = error instanceof Error ? error.message : String(error);
      notify(ctx, `Pi 自动压缩触发失败：${msg}`, "error");
    }
  };

  pi.on("session_start", () => {
    resetTransientState();
  });

  pi.on("session_shutdown", () => {
    resetTransientState();
  });

  pi.on("session_compact", () => {
    compacting = false;
    lastAttemptedLeafId = null;
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!enabled || compacting || event?.aborted) return;
    if (ctx.mode === "print" || ctx.mode === "json") return;
    if (!isAgyModel(ctx.model)) return;

    const usage = ctx.getContextUsage();
    const currentTokens = usage?.tokens ?? null;
    if (currentTokens === null || currentTokens < thresholdTokens) return;

    const leafId = ctx.sessionManager?.getLeafId?.() ?? null;
    if (leafId !== null && leafId === lastAttemptedLeafId) return;

    runCompact(ctx, {
      reasonText: `agy-cli 上下文已达 ${formatTokensShort(currentTokens)}（≥ ${formatTokensShort(thresholdTokens)}），自动触发 Pi 压缩…`,
      leafId,
    });
  });

  pi.registerCommand("agy-compact", {
    description: "查看或调整 agy-cli 自动触发 Pi 压缩的阈值（默认 450k）",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const lower = trimmed.toLowerCase();

      if (!trimmed || lower === "status") {
        const usage = ctx.getContextUsage();
        const currentText =
          usage?.tokens !== null && usage?.tokens !== undefined
            ? formatTokensShort(usage.tokens)
            : "未知";
        const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择";
        const matched = isAgyModel(ctx.model) ? "已命中" : "未命中";
        notify(
          ctx,
          `agy-compact：${enabled ? "已开启" : "已关闭"} · 阈值 ${formatTokensShort(thresholdTokens)} · 当前模型 ${modelLabel}（${matched}）· 上下文 ${currentText}`,
          "info",
        );
        return;
      }

      if (lower === "off" || lower === "disable") {
        enabled = false;
        notify(ctx, "已暂停本会话的 agy-cli 自动压缩", "info");
        return;
      }

      if (lower === "on" || lower === "enable") {
        enabled = true;
        lastAttemptedLeafId = null;
        notify(
          ctx,
          `已开启本会话的 agy-cli 自动压缩（阈值 ${formatTokensShort(thresholdTokens)}）`,
          "info",
        );
        return;
      }

      if (lower === "now" || lower.startsWith("now ")) {
        if (compacting) {
          notify(ctx, "Pi 压缩正在进行中…", "info");
          return;
        }
        const instructions = trimmed.slice(3).trim() || undefined;
        runCompact(ctx, {
          reasonText: "正在手动触发 Pi 压缩…",
          leafId: ctx.sessionManager?.getLeafId?.() ?? null,
          customInstructions: instructions,
        });
        return;
      }

      const parsed = parseThresholdTokens(trimmed);
      if (parsed === null) {
        notify(
          ctx,
          `无效参数 "${trimmed}"。用法：/agy-compact [status | on | off | now | 450k]（阈值最低 ${formatTokensShort(MIN_AGY_COMPACT_THRESHOLD_TOKENS)}）`,
          "warning",
        );
        return;
      }

      thresholdTokens = parsed;
      lastAttemptedLeafId = null;
      notify(ctx, `agy-cli 自动压缩阈值已设为 ${formatTokensShort(thresholdTokens)}`, "info");
    },
  });
}
