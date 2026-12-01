/**
 * Hairline single-line translucent status footer using Pi's official `ctx.ui.setFooter()`.
 *
 * Layout (1 line normally; 2nd line only when extensions publish status badges):
 *   dir · branch                                    Gemini 4 Neon · high   ━━━─────  36% · 378k/1M · $68.36
 *
 * Uses ultra-thin box-drawing glyphs (`━`/`─`), zero solid background fills, clean
 * Magpie/Antigravity model labels, anomaly-only cache warning, and progressive shedding
 * on narrow terminals so percentage and cost stay visible longest.
 */

import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const LOW_CACHE_HIT_THRESHOLD = 25;
const LOW_CACHE_MIN_PROMPT_TOKENS = 10_000;

export interface FooterUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  latestCacheHitRate?: number;
  latestPromptTokens?: number;
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count < 1000) return String(Math.round(count));
  if (count < 10_000) {
    const k = count / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  const m = count / 1_000_000;
  // Treat 1,000,000 and 1,048,576 (1 MiB window) cleanly as "1M".
  if (m < 1.06) return "1M";
  if (m < 10) return `${m.toFixed(1).replace(/\.0$/, "")}M`;
  return `${Math.round(m)}M`;
}

export function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "";
  return cost < 1 ? `$${cost.toFixed(3)}` : `$${cost.toFixed(2)}`;
}

export function formatCompactCwd(cwd: string, home = process.env.HOME || process.env.USERPROFILE): string {
  if (!cwd) return "~";
  try {
    const resolvedCwd = resolve(cwd);
    if (home) {
      const resolvedHome = resolve(home);
      const rel = relative(resolvedHome, resolvedCwd);
      if (rel === "") return "~";
      const inside = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      if (inside) {
        return basename(resolvedCwd) || "~";
      }
    }
    return basename(resolvedCwd) || resolvedCwd;
  } catch {
    return cwd;
  }
}

export function formatModelLabel(model: { id: string; name?: string; provider?: string } | undefined): string {
  if (!model) return "未选模型";
  const raw = (model.name || model.id || "").trim();
  // Magpie appends " · <upstream source>" to model names (e.g. "Gemini 4 Neon · Antigravity (local agy CLI)").
  const sepIdx = raw.indexOf(" · ");
  const withoutSource = sepIdx > 0 ? raw.slice(0, sepIdx) : raw;
  const cleaned = withoutSource
    .replace(/\s*\((?:Antigravity|Vertex|Google|OpenAI|Anthropic|local[^)]*)\)\s*$/i, "")
    .replace(/^(?:google-vertex|agy-cli|google-antigravity|workbuddy-ai|openai|anthropic)\//i, "")
    .trim();
  return cleaned || model.id;
}

function sanitizeStatus(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

export function renderContextBar(
  percent: number | null | undefined,
  theme: Theme,
  barWidth = 8,
): { bar: string; percentText: string; colorToken: "accent" | "warning" | "error" | "dim" } {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return {
      bar: theme.fg("borderMuted", "─".repeat(barWidth)),
      percentText: theme.fg("dim", "?%"),
      colorToken: "dim",
    };
  }
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = clamped > 0 ? Math.max(1, Math.round((clamped / 100) * barWidth)) : 0;
  const empty = Math.max(0, barWidth - filled);
  const colorToken: "accent" | "warning" | "error" =
    clamped >= 90 ? "error" : clamped >= 70 ? "warning" : "accent";
  const bar =
    (filled > 0 ? theme.fg(colorToken, "━".repeat(filled)) : "") +
    (empty > 0 ? theme.fg("borderMuted", "─".repeat(empty)) : "");
  const pctNum = clamped >= 10 || clamped === 0 ? `${Math.round(clamped)}%` : `${clamped.toFixed(1)}%`;
  const percentText = theme.fg(colorToken === "accent" ? "muted" : colorToken, pctNum);
  return { bar, percentText, colorToken };
}

export function collectSessionUsageTotals(entries: readonly unknown[]): FooterUsageTotals {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let latestCacheHitRate: number | undefined;
  let latestPromptTokens: number | undefined;

  const addUsage = (usage: unknown, trackCacheHit: boolean) => {
    if (!usage || typeof usage !== "object") return;
    const u = usage as {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: { total?: number };
    };
    const uIn = typeof u.input === "number" ? u.input : 0;
    const uOut = typeof u.output === "number" ? u.output : 0;
    const uCR = typeof u.cacheRead === "number" ? u.cacheRead : 0;
    const uCW = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
    const uCost = typeof u.cost?.total === "number" ? u.cost.total : 0;
    input += uIn;
    output += uOut;
    cacheRead += uCR;
    cacheWrite += uCW;
    cost += uCost;
    if (trackCacheHit) {
      const promptTotal = uIn + uCR + uCW;
      if (promptTotal > 0) {
        latestPromptTokens = promptTotal;
        latestCacheHitRate = (uCR / promptTotal) * 100;
      }
    }
  };

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: string;
      usage?: unknown;
      message?: { role?: string; usage?: unknown };
    };
    if (entry.type === "usage") {
      addUsage(entry.usage, false);
    } else if (entry.type === "message" && entry.message) {
      if (entry.message.role === "assistant") {
        addUsage(entry.message.usage, true);
      } else if (entry.message.role === "toolResult" && entry.message.usage) {
        addUsage(entry.message.usage, false);
      }
    } else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
      addUsage(entry.usage, false);
    }
  }

  return { input, output, cacheRead, cacheWrite, cost, latestCacheHitRate, latestPromptTokens };
}

export function renderFooterLines(params: {
  width: number;
  cwd: string;
  branch: string | null;
  sessionName?: string;
  model?: { id: string; name?: string; provider?: string; reasoning?: boolean; contextWindow?: number };
  thinkingLevel?: string;
  availableProviderCount?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  usageTotals: FooterUsageTotals;
  extensionStatuses: ReadonlyMap<string, string>;
  theme: Theme;
}): string[] {
  const {
    width,
    cwd,
    branch,
    sessionName,
    model,
    thinkingLevel,
    contextUsage,
    usageTotals,
    extensionStatuses,
    theme,
  } = params;
  const safeWidth = Math.max(1, width);
  const pad = " ";
  const innerWidth = Math.max(1, safeWidth - pad.length * 2);
  const dot = theme.fg("dim", " · ");

  const dirPart = theme.fg("muted", formatCompactCwd(cwd));
  const branchPart = branch ? theme.fg("dim", branch) : undefined;
  const sessionPart = sessionName?.trim() ? theme.fg("muted", sessionName.trim()) : undefined;

  const modelName = formatModelLabel(model);
  let modelPart = theme.fg("text", modelName);
  if (model?.reasoning) {
    const lvl = thinkingLevel || "off";
    const lvlStyled = lvl === "off" ? theme.fg("dim", "思考关") : theme.fg("muted", lvl);
    modelPart += `${dot}${lvlStyled}`;
  }

  const showLowCache =
    usageTotals.latestCacheHitRate !== undefined &&
    (usageTotals.latestPromptTokens ?? 0) >= LOW_CACHE_MIN_PROMPT_TOKENS &&
    usageTotals.latestCacheHitRate < LOW_CACHE_HIT_THRESHOLD;
  const lowCachePart = showLowCache
    ? theme.fg("warning", `缓存 ${Math.round(usageTotals.latestCacheHitRate!)}%`)
    : undefined;

  const ctxWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
  const tokenRatioPart =
    ctxWindow > 0 && typeof contextUsage?.tokens === "number" && Number.isFinite(contextUsage.tokens)
      ? theme.fg("dim", `${formatTokens(contextUsage.tokens)}/${formatTokens(ctxWindow)}`)
      : ctxWindow > 0
        ? theme.fg("dim", `?/${formatTokens(ctxWindow)}`)
        : undefined;

  const costStr = formatCost(usageTotals.cost);
  const costPart = costStr ? theme.fg("dim", costStr) : undefined;

  const buildLeft = (opts: { includeSession: boolean; includeBranch: boolean }) =>
    [dirPart, opts.includeBranch ? branchPart : undefined, opts.includeSession ? sessionPart : undefined]
      .filter(Boolean)
      .join(dot);

  const buildRight = (opts: {
    barWidth: number;
    includeTokens: boolean;
    includeCost: boolean;
    includeLowCache: boolean;
  }) => {
    const { bar, percentText } = renderContextBar(contextUsage?.percent, theme, Math.max(1, opts.barWidth));
    const metricBits = [
      percentText,
      opts.includeTokens ? tokenRatioPart : undefined,
      opts.includeCost ? costPart : undefined,
    ]
      .filter(Boolean)
      .join(dot);
    const barAndMetric = opts.barWidth > 0 ? `${bar}  ${metricBits}` : metricBits;
    const segments = [modelPart, opts.includeLowCache ? lowCachePart : undefined, barAndMetric].filter(Boolean);
    const gap = opts.barWidth >= 8 ? "   " : "  ";
    return segments.join(gap);
  };

  // Progressive shedding order:
  // 378k/1M -> sessionName -> branch -> shorter bar -> drop bar -> cost -> clip left/model
  const tiers = [
    { includeTokens: true, includeSession: true, includeBranch: true, barWidth: 8, includeCost: true, includeLowCache: true },
    { includeTokens: false, includeSession: true, includeBranch: true, barWidth: 8, includeCost: true, includeLowCache: true },
    { includeTokens: false, includeSession: false, includeBranch: true, barWidth: 6, includeCost: true, includeLowCache: true },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 6, includeCost: true, includeLowCache: true },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 0, includeCost: true, includeLowCache: true },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 0, includeCost: false, includeLowCache: false },
  ];

  const minGap = 2;
  let mainLine = "";
  for (const tier of tiers) {
    const left = buildLeft(tier);
    const right = buildRight(tier);
    const lw = visibleWidth(left);
    const rw = visibleWidth(right);
    if (lw + minGap + rw <= innerWidth) {
      mainLine = `${pad}${left}${" ".repeat(innerWidth - lw - rw)}${right}`;
      break;
    }
  }
  if (!mainLine) {
    const fallbackRight = buildRight({
      barWidth: 0,
      includeTokens: false,
      includeCost: true,
      includeLowCache: false,
    });
    const rw = visibleWidth(fallbackRight);
    if (rw + minGap + 4 <= innerWidth) {
      const clippedLeft = truncateToWidth(dirPart, innerWidth - rw - minGap, "…");
      const gap = Math.max(minGap, innerWidth - visibleWidth(clippedLeft) - rw);
      mainLine = `${pad}${clippedLeft}${" ".repeat(gap)}${fallbackRight}`;
    } else {
      mainLine = `${pad}${truncateToWidth(fallbackRight, innerWidth, "…")}`;
    }
  }

  const lines = [mainLine];
  const sortedStatuses = Array.from(extensionStatuses.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) => sanitizeStatus(text))
    .filter(Boolean);
  if (sortedStatuses.length > 0) {
    const statusLine = sortedStatuses.join(dot);
    lines.push(`${pad}${truncateToWidth(statusLine, innerWidth, theme.fg("dim", "…"))}`);
  }

  return lines.map((line) => (visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "") : line));
}

export default function piUiFooterExtension(pi: ExtensionAPI) {
  let activeCtx: ExtensionContext | undefined;

  const installFooter = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    activeCtx = ctx;

    ctx.ui.setFooter((tui, theme, footerData: ReadonlyFooterDataProvider) => {
      const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
      let cachedEntryCount = -1;
      let cachedLeafId: string | null | undefined;
      let cachedTotals: FooterUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

      const getTotals = (): FooterUsageTotals => {
        const sm = activeCtx?.sessionManager;
        const entries = sm?.getEntries?.() ?? [];
        const leafId = sm?.getLeafId?.();
        if (entries.length === cachedEntryCount && leafId === cachedLeafId) {
          return cachedTotals;
        }
        cachedEntryCount = entries.length;
        cachedLeafId = leafId;
        cachedTotals = collectSessionUsageTotals(entries);
        return cachedTotals;
      };

      const component: Component & { dispose(): void } = {
        render(width: number) {
          const curCtx = activeCtx ?? ctx;
          const cwd = curCtx.sessionManager?.getCwd?.() ?? curCtx.cwd;
          const sessionName = curCtx.sessionManager?.getSessionName?.();
          const contextUsage = curCtx.getContextUsage?.();
          const thinkingLevel = pi.getThinkingLevel?.();
          return renderFooterLines({
            width,
            cwd,
            branch: footerData.getGitBranch(),
            sessionName,
            model: curCtx.model,
            thinkingLevel,
            availableProviderCount: footerData.getAvailableProviderCount(),
            contextUsage,
            usageTotals: getTotals(),
            extensionStatuses: footerData.getExtensionStatuses(),
            theme,
          });
        },
        invalidate() {
          cachedEntryCount = -1;
        },
        dispose() {
          unsubBranch();
        },
      };
      return component;
    });
  };

  pi.on("session_start", (_event, ctx) => {
    installFooter(ctx);
  });

  pi.on("session_shutdown", () => {
    activeCtx?.ui?.setFooter?.(undefined);
    activeCtx = undefined;
  });
}
