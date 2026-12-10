/**
 * Keeps Pi's native `compaction.modelOverrides` in sync for all `agy-cli/*`
 * models so Pi's built-in compaction (including mid-run compaction between tool
 * turns) triggers at 450K tokens (configurable via `PI_AGY_COMPACT_THRESHOLD`)
 * before `agy`'s own backend auto-compaction (~550K) kicks in.
 *
 * Manual compaction stays unified on Pi's native `/compact` command.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS = 450_000;
export const MIN_AGY_COMPACT_THRESHOLD_TOKENS = 50_000;

export interface AgyModelLike {
  provider?: string;
  id?: string;
  contextWindow?: number;
}

export interface SyncOverridesResult {
  added: string[];
  settingsPath: string;
}

export function isAgyModel(model?: AgyModelLike): boolean {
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

export function computeAgyReserveTokens(contextWindow: number, thresholdTokens: number): number | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= thresholdTokens) return null;
  const reserve = Math.round(contextWindow - thresholdTokens);
  return Number.isSafeInteger(reserve) && reserve > 0 ? reserve : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Sync missing `compaction.modelOverrides` entries for all `agy-cli/*` models
 * into global `settings.json` without overwriting any user-configured entry.
 */
export function syncAgyModelOverrides(
  models: readonly AgyModelLike[],
  thresholdTokens: number,
  settingsPath = join(getAgentDir(), "settings.json"),
): SyncOverridesResult {
  const candidates = new Map<string, number>();
  for (const model of models) {
    if (!isAgyModel(model)) continue;
    if (typeof model.provider !== "string" || typeof model.id !== "string") continue;
    if (typeof model.contextWindow !== "number") continue;
    const reserveTokens = computeAgyReserveTokens(model.contextWindow, thresholdTokens);
    if (reserveTokens === null) continue;
    candidates.set(`${model.provider}/${model.id}`, reserveTokens);
  }
  if (candidates.size === 0) {
    return { added: [], settingsPath };
  }

  let raw = "";
  let parsed: Record<string, unknown> = {};
  const existed = existsSync(settingsPath);
  if (existed) {
    try {
      raw = readFileSync(settingsPath, "utf8");
      const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (!isPlainObject(data)) return { added: [], settingsPath };
      parsed = data;
    } catch {
      // Never overwrite malformed or unreadable settings.json.
      return { added: [], settingsPath };
    }
  }

  if (parsed.compaction !== undefined && !isPlainObject(parsed.compaction)) {
    return { added: [], settingsPath };
  }
  const compaction: Record<string, unknown> = isPlainObject(parsed.compaction)
    ? { ...parsed.compaction }
    : {};

  if (compaction.modelOverrides !== undefined && !isPlainObject(compaction.modelOverrides)) {
    return { added: [], settingsPath };
  }
  const modelOverrides: Record<string, unknown> = isPlainObject(compaction.modelOverrides)
    ? { ...compaction.modelOverrides }
    : {};

  const added: string[] = [];
  for (const [modelKey, reserveTokens] of candidates) {
    const existing = modelOverrides[modelKey];
    if (isPlainObject(existing) && typeof existing.reserveTokens === "number") {
      continue;
    }
    if (existing !== undefined && !isPlainObject(existing)) {
      continue;
    }
    modelOverrides[modelKey] = {
      ...(isPlainObject(existing) ? existing : {}),
      reserveTokens,
    };
    added.push(modelKey);
  }

  if (added.length === 0) {
    return { added: [], settingsPath };
  }

  const next = {
    ...parsed,
    compaction: {
      ...compaction,
      modelOverrides,
    },
  };

  const useCrlf = raw.includes("\r\n");
  const hasTrailingNewline = existed ? raw.endsWith("\n") : true;
  let serialized = JSON.stringify(next, null, 2);
  if (useCrlf) serialized = serialized.replace(/\n/g, "\r\n");
  if (hasTrailingNewline) serialized += useCrlf ? "\r\n" : "\n";

  const tmpPath = `${settingsPath}.agy-compact-${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(tmpPath, serialized, "utf8");
    renameSync(tmpPath, settingsPath);
  } catch {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore best-effort temp cleanup errors.
      }
    }
    return { added: [], settingsPath };
  }

  return { added, settingsPath };
}

export default function piToolAgyCompactExtension(pi: ExtensionAPI) {
  const thresholdTokens = resolveInitialThreshold();
  const newlyAddedKeys = new Set<string>();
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

  const syncFromContext = (ctx: ExtensionContext, extraModel?: AgyModelLike) => {
    const models: AgyModelLike[] = [];
    try {
      const registered = ctx.modelRegistry?.getAll?.();
      if (Array.isArray(registered)) models.push(...registered);
    } catch {
      // Ignore registry read issues; still check active model below.
    }
    if (ctx.model) models.push(ctx.model);
    if (extraModel) models.push(extraModel);

    const { added } = syncAgyModelOverrides(models, thresholdTokens);
    if (added.length > 0) {
      for (const key of added) newlyAddedKeys.add(key);
      notify(
        ctx,
        `已为 ${added.length} 个新 agy-cli 模型同步 Pi 原生 ${formatTokensShort(thresholdTokens)} 压缩阈值（下次启动或 /reload 后全链路生效）`,
        "info",
      );
    }
  };

  pi.on("session_start", (_event, ctx) => {
    resetTransientState();
    syncFromContext(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    syncFromContext(ctx, event.model);
  });

  pi.on("session_shutdown", () => {
    resetTransientState();
  });

  pi.on("session_compact", () => {
    compacting = false;
    lastAttemptedLeafId = null;
  });

  // Fallback only for newly discovered agy-cli models written during this process
  // before SettingsManager reloads settings.json on the next launch or /reload.
  pi.on("agent_settled", (event, ctx) => {
    if (compacting || event?.aborted) return;
    if (ctx.mode === "print" || ctx.mode === "json") return;
    if (!ctx.model || !isAgyModel(ctx.model)) return;

    const modelKey = `${ctx.model.provider}/${ctx.model.id}`;
    if (!newlyAddedKeys.has(modelKey)) return;

    const usage = ctx.getContextUsage();
    const currentTokens = usage?.tokens ?? null;
    if (currentTokens === null || currentTokens < thresholdTokens) return;

    const leafId = ctx.sessionManager?.getLeafId?.() ?? null;
    if (leafId !== null && leafId === lastAttemptedLeafId) return;

    compacting = true;
    lastAttemptedLeafId = leafId;
    notify(
      ctx,
      `新 agy-cli 模型上下文已达 ${formatTokensShort(currentTokens)}（≥ ${formatTokensShort(thresholdTokens)}），触发 Pi 原生压缩…`,
      "info",
    );
    try {
      ctx.compact({
        onComplete: () => {
          compacting = false;
          lastAttemptedLeafId = null;
        },
        onError: () => {
          compacting = false;
        },
      });
    } catch {
      compacting = false;
    }
  });
}
