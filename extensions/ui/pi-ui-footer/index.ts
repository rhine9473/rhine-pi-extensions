/**
 * Hairline single-line translucent status footer using Pi's official `ctx.ui.setFooter()`.
 *
 * Layout (1 line normally; 2nd line only when extensions publish status badges):
 *   dir · branch                        Gemini 4 Neon · high   缓存 99.2%   ━━━───────  33.4% · 350k/1.05M · $43.91
 *
 * Uses ultra-thin box-drawing glyphs (`━`/`─`), zero solid background fills, clean
 * Magpie/Antigravity model labels, live cache hit rate (highlighted on low hit), accurate
 * 1-decimal percentage + token window formatting, and progressive shedding on narrow screens.
 */

import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

const LOW_CACHE_HIT_THRESHOLD = 25;
const LOW_CACHE_MIN_PROMPT_TOKENS = 10_000;
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevelValue = (typeof EXTENDED_THINKING_LEVELS)[number];

export interface FooterHitZones {
  thinking?: { start: number; end: number };
}

export function getSupportedThinkingLevels(
  model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> } | undefined,
): ThinkingLevelValue[] {
  if (!model?.reasoning) return ["off"];
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function nextThinkingLevel(
  model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> } | undefined,
  currentLevel: string | undefined,
): ThinkingLevelValue | undefined {
  if (!model?.reasoning) return undefined;
  const levels = getSupportedThinkingLevels(model);
  if (levels.length <= 1) return undefined;
  const idx = levels.indexOf((currentLevel ?? "off") as ThinkingLevelValue);
  return levels[(idx + 1) % levels.length];
}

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
  if (m < 10) return `${Number(m.toFixed(2))}M`;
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
  barWidth = 10,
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
  const pctNum = clamped >= 100 ? "100%" : `${clamped.toFixed(1)}%`;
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

export function renderFooterWithHitZones(params: {
  width: number;
  cwd: string;
  branch: string | null;
  sessionName?: string;
  model?: {
    id: string;
    name?: string;
    provider?: string;
    reasoning?: boolean;
    contextWindow?: number;
    thinkingLevelMap?: Record<string, string | null | undefined>;
  };
  thinkingLevel?: string;
  availableProviderCount?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  usageTotals: FooterUsageTotals;
  extensionStatuses: ReadonlyMap<string, string>;
  theme: Theme;
}): { lines: string[]; hitZones: FooterHitZones } {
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
  const modelNameStyled = theme.fg("text", modelName);
  let modelPart = modelNameStyled;
  let thinkingOffsetInRight: { start: number; end: number } | undefined;
  if (model?.reasoning) {
    const lvl = thinkingLevel || "off";
    const lvlStyled = lvl === "off" ? theme.fg("dim", "思考关") : theme.fg("muted", lvl);
    const start = visibleWidth(modelNameStyled) + visibleWidth(dot);
    thinkingOffsetInRight = { start, end: start + visibleWidth(lvlStyled) };
    modelPart += `${dot}${lvlStyled}`;
  }

  const isLowCache =
    usageTotals.latestCacheHitRate !== undefined &&
    (usageTotals.latestPromptTokens ?? 0) >= LOW_CACHE_MIN_PROMPT_TOKENS &&
    usageTotals.latestCacheHitRate < LOW_CACHE_HIT_THRESHOLD;
  const hasCacheRate =
    usageTotals.latestCacheHitRate !== undefined &&
    (usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0 || isLowCache);
  const cachePart = hasCacheRate
    ? theme.fg(isLowCache ? "warning" : "dim", `缓存 ${usageTotals.latestCacheHitRate!.toFixed(1)}%`)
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
    cacheMode: "all" | "lowOnly" | "none";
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
    const shownCache =
      opts.cacheMode === "all" ? cachePart : opts.cacheMode === "lowOnly" && isLowCache ? cachePart : undefined;
    const segments = [modelPart, shownCache, barAndMetric].filter(Boolean);
    const gap = opts.barWidth >= 8 ? "   " : "  ";
    return segments.join(gap);
  };

  // Progressive shedding order:
  // 350k/1.05M -> sessionName -> normal cache rate -> branch -> shorter bar -> drop bar -> cost -> clip left/model
  const tiers: Array<{
    includeTokens: boolean;
    includeSession: boolean;
    includeBranch: boolean;
    barWidth: number;
    includeCost: boolean;
    cacheMode: "all" | "lowOnly" | "none";
  }> = [
    { includeTokens: true, includeSession: true, includeBranch: true, barWidth: 10, includeCost: true, cacheMode: "all" },
    { includeTokens: false, includeSession: true, includeBranch: true, barWidth: 10, includeCost: true, cacheMode: "all" },
    { includeTokens: false, includeSession: false, includeBranch: true, barWidth: 6, includeCost: true, cacheMode: "all" },
    { includeTokens: false, includeSession: false, includeBranch: true, barWidth: 6, includeCost: true, cacheMode: "lowOnly" },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 6, includeCost: true, cacheMode: "lowOnly" },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 0, includeCost: true, cacheMode: "lowOnly" },
    { includeTokens: false, includeSession: false, includeBranch: false, barWidth: 0, includeCost: false, cacheMode: "none" },
  ];

  const minGap = 2;
  let mainLine = "";
  let rightStartCol = -1;
  for (const tier of tiers) {
    const left = buildLeft(tier);
    const right = buildRight(tier);
    const lw = visibleWidth(left);
    const rw = visibleWidth(right);
    if (lw + minGap + rw <= innerWidth) {
      const gap = innerWidth - lw - rw;
      mainLine = `${pad}${left}${" ".repeat(gap)}${right}`;
      rightStartCol = pad.length + lw + gap;
      break;
    }
  }
  if (!mainLine) {
    const fallbackRight = buildRight({
      barWidth: 0,
      includeTokens: false,
      includeCost: true,
      cacheMode: "none",
    });
    const rw = visibleWidth(fallbackRight);
    if (rw + minGap + 4 <= innerWidth) {
      const clippedLeft = truncateToWidth(dirPart, innerWidth - rw - minGap, "…");
      const gap = Math.max(minGap, innerWidth - visibleWidth(clippedLeft) - rw);
      mainLine = `${pad}${clippedLeft}${" ".repeat(gap)}${fallbackRight}`;
      rightStartCol = pad.length + visibleWidth(clippedLeft) + gap;
    } else {
      mainLine = `${pad}${truncateToWidth(fallbackRight, innerWidth, "…")}`;
      rightStartCol = pad.length;
    }
  }

  const hitZones: FooterHitZones = {};
  if (thinkingOffsetInRight && rightStartCol >= 0) {
    const start = rightStartCol + thinkingOffsetInRight.start;
    const end = rightStartCol + thinkingOffsetInRight.end;
    if (end <= safeWidth) {
      hitZones.thinking = { start: Math.max(0, start - 1), end: Math.min(safeWidth, end + 1) };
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

  return {
    lines: lines.map((line) => (visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "") : line)),
    hitZones,
  };
}

export function renderFooterLines(params: Parameters<typeof renderFooterWithHitZones>[0]): string[] {
  return renderFooterWithHitZones(params).lines;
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

      let lastHitZones: FooterHitZones = {};

      const component: Component & { dispose(): void } = {
        render(width: number) {
          const curCtx = activeCtx ?? ctx;
          const cwd = curCtx.sessionManager?.getCwd?.() ?? curCtx.cwd;
          const sessionName = curCtx.sessionManager?.getSessionName?.();
          const contextUsage = curCtx.getContextUsage?.();
          const thinkingLevel = pi.getThinkingLevel?.();
          const result = renderFooterWithHitZones({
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
          lastHitZones = result.hitZones;
          return result.lines;
        },
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
          if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
          const zone = lastHitZones.thinking;
          if (!zone || event.x < zone.start || event.x >= zone.end) return undefined;
          const curCtx = activeCtx ?? ctx;
          const next = nextThinkingLevel(curCtx.model, pi.getThinkingLevel?.());
          if (!next || typeof pi.setThinkingLevel !== "function") return undefined;
          pi.setThinkingLevel(next);
          tui.requestRender();
          return { handled: true, focus: false, render: true };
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
