import { basename, isAbsolute, relative } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  fitNavigationSides,
  renderNavigationMetrics,
  type BelowEditorStripState,
} from "../../../shared/below-editor-navigation.ts";
import {
  unreadActivityCounts,
  type ActivityCounts,
} from "../../../shared/activity-status.ts";
import { SPINNER_INTERVAL_MS, spinnerFrame } from "../../../shared/spinner.ts";
import { sanitizeTerminalText } from "../../../shared/terminal-text.ts";
import {
  formatElapsed,
  type LiveToolState,
  type SubagentSnapshot,
} from "./src/domain.ts";
import { contextPercent } from "../../../shared/context-utilization.ts";

export interface SubagentStripEntry {
  snapshot: SubagentSnapshot;
  visible: readonly SubagentSnapshot[];
  counts: ActivityCounts;
  compact?: boolean;
}

export type SubagentActivityKind =
  | "tool"
  | "writing"
  | "thinking"
  | "waiting"
  | "done"
  | "aborted"
  | "error";

export interface SubagentActivity {
  readonly kind: SubagentActivityKind;
  readonly toolName?: string;
  readonly toolMultiplier?: string;
  readonly detail?: string;
  readonly extraCount?: string;
}

export interface ThinkingHintState {
  text?: string;
  shownAt: number;
  bucket: number;
  length: number;
  candidate?: string;
}

export const MAX_DETAIL_ROWS = 6;
export const SUBAGENT_STRIP_INTERVAL_MS = SPINNER_INTERVAL_MS * 2; // 240ms: phase-locked 2x spinner cadence
export const THINKING_DWELL_MS = 2_000;
const THINKING_TAIL_CHARS = 2_048;
const THINKING_BUCKET_STEP = 256;
const THINKING_HINT_MAX_WIDTH = 40;
const NARROW_SINGLE_LINE_WIDTH = 40;
const NARROW_COMPACT_HEADER_WIDTH = 70;
const CTX_WARN_PERCENT = 70;
const CTX_ERROR_PERCENT = 90;

/**
 * Changes only on lifecycle or layout-mode transitions (spawn, settle, abort,
 * dashboard open/close). Streaming text and tool updates ride the 240ms tick
 * rather than triggering immediate full-screen repaints per token.
 */
export function subagentStripEntryKey(entry: SubagentStripEntry | undefined) {
  if (!entry) return undefined;
  const rowsKey = entry.visible
    .map((s) => `${s.id}:${s.status}:${s.outcome ?? ""}`)
    .join(",");
  return `${entry.compact ? "1" : "0"}|${rowsKey}`;
}

function cleanLine(value: string) {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

/** Normalize every title before it enters snapshots, artifacts, or the TUI. */
export function normalizeSubagentTitle(value: string, fallback = "subagent") {
  // Bound on code points: `slice` measures UTF-16 units and can end on the high
  // half of a surrogate pair, which then reaches snapshots and the TUI broken.
  return [...cleanLine(value)].slice(0, 160).join("") || fallback;
}

/**
 * Visible subagents for the current unread window, kept in stable `createdAt`
 * order so rows never jump around while a batch is executing.
 */
export function selectVisibleSubagents(
  snapshots: readonly SubagentSnapshot[],
  acknowledgedAt: number,
): SubagentSnapshot[] {
  return snapshots
    .filter(
      (snapshot) =>
        snapshot.status === "running" ||
        snapshot.settledAt === undefined ||
        snapshot.settledAt >= acknowledgedAt,
    )
    .sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
}

/** Prefer the newest running child, then the newest unread settled child. */
export function selectSubagentStripEntry(
  snapshots: readonly SubagentSnapshot[],
  acknowledgedAt: number,
  options?: { compact?: boolean },
): SubagentStripEntry | undefined {
  const counts = unreadActivityCounts(snapshots, acknowledgedAt);
  const visible = selectVisibleSubagents(snapshots, acknowledgedAt);
  const candidates = visible.some((snapshot) => snapshot.status === "running")
    ? visible.filter((snapshot) => snapshot.status === "running")
    : visible;
  let selected: SubagentSnapshot | undefined;
  for (const snapshot of candidates) {
    const timestamp = snapshot.settledAt ?? snapshot.createdAt;
    const selectedTimestamp = selected
      ? (selected.settledAt ?? selected.createdAt)
      : -Infinity;
    if (timestamp >= selectedTimestamp) selected = snapshot;
  }
  return selected
    ? {
        snapshot: selected,
        visible,
        counts,
        compact: options?.compact,
      }
    : undefined;
}

/**
 * Dynamic row budget for below-editor detail rows so short terminals (e.g.
 * 18-row VS Code integrated panels) keep healthy conversation headroom.
 */
export function computeSubagentDetailRows(terminalRows?: number): number {
  const rows =
    typeof terminalRows === "number" &&
    Number.isFinite(terminalRows) &&
    terminalRows > 0
      ? terminalRows
      : 24;
  if (rows < 14) return 0;
  return Math.min(MAX_DETAIL_ROWS, Math.floor((rows - 10) / 2));
}

function unescapeJsonStringFragment(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw
      .replace(/\\n/g, " ")
      .replace(/\\r/g, " ")
      .replace(/\\t/g, " ")
      .replace(/\\\\/g, "\\")
      .replace(/\\"/g, '"');
  }
}

/**
 * Extract a string field from a possibly truncated JSON args preview without
 * requiring the full payload to be valid JSON.
 */
function extractJsonStringField(raw: string, key: string): string | undefined {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"?`);
  const match = pattern.exec(raw);
  if (!match) return undefined;
  const decoded = cleanLine(unescapeJsonStringFragment(match[1]));
  return decoded || undefined;
}

function extractJsonNumberField(raw: string, key: string): number | undefined {
  const pattern = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`);
  const match = pattern.exec(raw);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function shortenDisplayPath(rawPath: string, cwd?: string): string {
  const cleaned = cleanLine(rawPath).replace(/^@/, "");
  if (!cleaned) return "";
  let display = cleaned;
  if (cwd && isAbsolute(cleaned)) {
    const rel = relative(cwd, cleaned);
    if (rel === "") display = ".";
    else if (!rel.startsWith("..") && !isAbsolute(rel)) display = rel;
  }
  const normalized = display.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 2) return normalized;
  return segments.slice(-2).join("/") || basename(normalized);
}

/**
 * Extract a compact, safe target preview from a tool call's name and bounded
 * JSON `argsPreview` (tolerating 4KB truncation).
 */
export function extractToolTarget(
  toolName: string,
  argsPreview?: string,
  cwd?: string,
): string | undefined {
  const name = cleanLine(toolName).toLowerCase();
  const raw = sanitizeTerminalText(argsPreview ?? "").trim();
  if (!raw) return undefined;

  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    // Truncated JSON preview: fall back to prefix regex extraction below.
  }

  const getStr = (key: string): string | undefined => {
    if (parsed && typeof parsed[key] === "string") {
      const cleaned = cleanLine(parsed[key] as string);
      return cleaned || undefined;
    }
    return extractJsonStringField(raw, key);
  };

  const getNum = (key: string): number | undefined => {
    if (parsed && typeof parsed[key] === "number" && Number.isFinite(parsed[key])) {
      return parsed[key] as number;
    }
    return extractJsonNumberField(raw, key);
  };

  switch (name) {
    case "read": {
      const pathVal = getStr("path") ?? getStr("Path");
      if (!pathVal) return undefined;
      const shortPath = shortenDisplayPath(pathVal, cwd);
      const offset = getNum("offset") ?? getNum("StartLine");
      const limit = getNum("limit");
      const endLine = getNum("EndLine");
      if (offset !== undefined && limit !== undefined) {
        return `${shortPath}:${offset}-${offset + limit - 1}`;
      }
      if (offset !== undefined && endLine !== undefined) {
        return `${shortPath}:${offset}-${endLine}`;
      }
      if (offset !== undefined) {
        return `${shortPath}:${offset}-`;
      }
      return shortPath;
    }
    case "edit":
    case "write":
    case "ls": {
      const pathVal = getStr("path") ?? getStr("Path");
      return pathVal ? shortenDisplayPath(pathVal, cwd) : undefined;
    }
    case "bash":
    case "powershell": {
      const cmd = getStr("command") ?? getStr("CommandLine");
      return cmd || undefined;
    }
    case "grep":
    case "rg":
    case "find":
    case "fd": {
      const pattern = getStr("pattern") ?? getStr("query");
      const pathVal = getStr("path");
      if (pattern && pathVal) {
        return `${pattern} (${shortenDisplayPath(pathVal, cwd)})`;
      }
      return pattern ?? (pathVal ? shortenDisplayPath(pathVal, cwd) : undefined);
    }
    case "codemode": {
      const summary = getStr("toolSummary");
      if (summary) return summary;
      const code = getStr("code");
      if (code) {
        const callMatch = /tools\.([a-zA-Z0-9_]+)/.exec(code);
        if (callMatch) return callMatch[1];
      }
      return undefined;
    }
    default: {
      const candidate =
        getStr("path") ??
        getStr("command") ??
        getStr("query") ??
        getStr("pattern") ??
        getStr("url") ??
        getStr("name") ??
        getStr("id");
      if (!candidate) return undefined;
      return candidate.includes("/") || candidate.includes("\\")
        ? shortenDisplayPath(candidate, cwd)
        : candidate;
    }
  }
}

function stripThinkingMarkdown(text: string): string {
  return cleanLine(
    text
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*[-*•]\s+/, "")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1"),
  );
}

/**
 * Extract a stable, complete phrase from the tail of a thinking stream:
 * prefer the latest closed `**bold heading**`, then the latest complete
 * sentence ending with punctuation. Never returns an incomplete streaming tail.
 */
export function extractThinkingCandidate(thinking: string): string | undefined {
  const sanitized = sanitizeTerminalText(thinking);
  if (!sanitized.trim()) return undefined;
  const tail =
    sanitized.length > THINKING_TAIL_CHARS
      ? sanitized.slice(-THINKING_TAIL_CHARS)
      : sanitized;

  // 1. Prefer the latest closed markdown bold heading (e.g. Gemini thinking headers).
  const boldMatches = [...tail.matchAll(/\*\*([^*\r\n]{3,80})\*\*/g)];
  for (let i = boldMatches.length - 1; i >= 0; i--) {
    const cleaned = stripThinkingMarkdown(boldMatches[i][1]);
    if (cleaned.length >= 3) {
      return truncateToWidth(cleaned, THINKING_HINT_MAX_WIDTH, "…");
    }
  }

  // 2. Fallback: latest complete sentence ending with terminal punctuation.
  const lines = tail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("```")) continue;
    const sentences = [
      ...line.matchAll(/[^。.!?！？\r\n]{4,160}[。.!?！？]/g),
    ];
    for (let j = sentences.length - 1; j >= 0; j--) {
      const cleaned = stripThinkingMarkdown(sentences[j][0]).replace(
        /[。.!?！？]+$/,
        "",
      );
      if (cleaned.length >= 4) {
        return truncateToWidth(cleaned, THINKING_HINT_MAX_WIDTH, "…");
      }
    }
  }

  return undefined;
}

function resolveThinkingHint(
  snapId: string,
  thinking: string,
  now: number,
  cache?: Map<string, ThinkingHintState>,
): string | undefined {
  const bucket = Math.floor(thinking.length / THINKING_BUCKET_STEP);
  const existing = cache?.get(snapId);
  const restarted = existing !== undefined && thinking.length < existing.length;

  let candidate: string | undefined;
  if (
    existing &&
    !restarted &&
    (existing.length === thinking.length ||
      (existing.candidate !== undefined && existing.bucket === bucket))
  ) {
    candidate = existing.candidate;
  } else {
    candidate = extractThinkingCandidate(thinking);
  }

  if (!cache) return candidate;

  if (
    !restarted &&
    existing?.text &&
    now - existing.shownAt < THINKING_DWELL_MS
  ) {
    existing.bucket = bucket;
    existing.length = thinking.length;
    existing.candidate = candidate;
    return existing.text;
  }

  if (candidate) {
    const unchanged = !restarted && existing?.text === candidate;
    cache.set(snapId, {
      text: candidate,
      shownAt: unchanged ? existing.shownAt : now,
      bucket,
      length: thinking.length,
      candidate,
    });
    return candidate;
  }

  cache.set(snapId, {
    text: undefined,
    shownAt: now,
    bucket,
    length: thinking.length,
    candidate: undefined,
  });
  return undefined;
}

function findLastCompletedTool(
  snap: SubagentSnapshot,
): { name: string; argsPreview?: string } | undefined {
  for (let i = snap.liveTools.length - 1; i >= 0; i--) {
    const tool = snap.liveTools[i];
    if (tool.done) return tool;
  }
  for (let i = snap.transcript.length - 1; i >= 0; i--) {
    const item = snap.transcript[i];
    if (item.kind === "assistant") {
      for (let j = item.parts.length - 1; j >= 0; j--) {
        const part = item.parts[j];
        if (part.type === "toolCall") {
          return { name: part.name, argsPreview: part.argsPreview };
        }
      }
    }
  }
  return undefined;
}

function formatCompactToolSummary(
  tool: { name: string; argsPreview?: string },
  cwd?: string,
): string {
  const name = cleanLine(tool.name) || "tool";
  const target = extractToolTarget(name, tool.argsPreview, cwd);
  return target ? `${name} ${target}` : name;
}

/**
 * Derive a concise, low-flicker activity summary for one subagent snapshot.
 * Shared by both the below-editor monitor strip and the `/subagents` dashboard.
 */
export function describeSubagentActivity(
  snap: SubagentSnapshot,
  now = Date.now(),
  thinkingCache?: Map<string, ThinkingHintState>,
): SubagentActivity {
  if (snap.status === "done") {
    thinkingCache?.delete(snap.id);
    return { kind: "done", detail: "完成" };
  }
  if (snap.status === "error") {
    thinkingCache?.delete(snap.id);
    if (snap.outcome === "interrupted") {
      return { kind: "aborted", detail: "已中止" };
    }
    const firstErrorLine =
      sanitizeTerminalText(snap.errorText ?? "")
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, " ").trim())
        .find(Boolean) ?? "执行失败";
    return { kind: "error", detail: firstErrorLine };
  }

  // Running: 1. Active tool calls
  const activeTools: LiveToolState[] = snap.liveTools.filter((t) => !t.done);
  if (activeTools.length > 0) {
    const primary = activeTools[0];
    const name = cleanLine(primary.name) || "tool";
    const sameNameCount = activeTools.filter(
      (t) => cleanLine(t.name) === name,
    ).length;
    const target = extractToolTarget(name, primary.argsPreview, snap.cwd);
    return {
      kind: "tool",
      toolName: name,
      ...(sameNameCount > 1 ? { toolMultiplier: `×${sameNameCount}` } : {}),
      ...(target ? { detail: target } : {}),
      ...(activeTools.length > 1
        ? { extraCount: `+${activeTools.length - 1}` }
        : {}),
    };
  }

  // Running: 2. Streaming assistant reply text (static phrase, never token-tail flicker)
  if (snap.liveAssistant?.text.trim()) {
    return { kind: "writing", detail: "撰写回复…" };
  }

  // Running: 3. Streaming thinking (dwell-locked complete header/sentence or static fallback)
  const thinking = snap.liveAssistant?.thinking;
  if (thinking && thinking.trim()) {
    const hint = resolveThinkingHint(snap.id, thinking, now, thinkingCache);
    return {
      kind: "thinking",
      detail: hint ? `思考 · ${hint}` : "思考中…",
    };
  }

  // Running: 4. Waiting between turns
  const lastTool = findLastCompletedTool(snap);
  if (lastTool) {
    return {
      kind: "waiting",
      detail: `等待 · ${formatCompactToolSummary(lastTool, snap.cwd)}`,
    };
  }
  return { kind: "waiting", detail: "等待模型…" };
}

/**
 * Render one `SubagentActivity` within `maxWidth` columns using the repo's
 * shared color tokens.
 */
export function formatSubagentActivity(
  activity: SubagentActivity,
  theme: Pick<Theme, "fg">,
  maxWidth: number,
): string {
  if (maxWidth <= 0) return "";
  switch (activity.kind) {
    case "tool": {
      const name = activity.toolName ?? "tool";
      const head =
        theme.fg("toolTitle", name) +
        (activity.toolMultiplier ? theme.fg("dim", activity.toolMultiplier) : "");
      const tail = activity.extraCount
        ? ` ${theme.fg("dim", activity.extraCount)}`
        : "";
      if (!activity.detail) {
        return truncateToWidth(head + tail, maxWidth, "…");
      }
      const tailWidth = visibleWidth(tail);
      const headWidth = visibleWidth(head);
      const targetBudget = maxWidth - headWidth - tailWidth - 1;
      if (targetBudget <= 2) {
        return truncateToWidth(head + tail, maxWidth, "…");
      }
      const target = theme.fg(
        "muted",
        truncateToWidth(activity.detail, targetBudget, "…"),
      );
      return truncateToWidth(`${head} ${target}${tail}`, maxWidth, "…");
    }
    case "thinking":
    case "waiting":
      return theme.fg(
        "dim",
        truncateToWidth(activity.detail ?? "", maxWidth, "…"),
      );
    case "writing":
    case "done":
    case "aborted":
      return theme.fg(
        "muted",
        truncateToWidth(activity.detail ?? "", maxWidth, "…"),
      );
    case "error":
      return theme.fg(
        "error",
        truncateToWidth(activity.detail ?? "", maxWidth, "…"),
      );
  }
}

function statusColor(status: SubagentSnapshot["status"]) {
  if (status === "running") return "warning" as const;
  if (status === "done") return "success" as const;
  return "error" as const;
}

/**
 * Unified status glyph across the below-editor strip and `/subagents` picker:
 * - running: synchronized braille spinner (`warning`)
 * - done: `✓` (`success`)
 * - interrupted: `■` (`muted`)
 * - failed: `✕` (`error`)
 */
export function subagentStatusGlyph(
  snapshot: Pick<SubagentSnapshot, "status" | "outcome">,
  theme: Pick<Theme, "fg">,
  now: number,
  selected = false,
): string {
  const tone = (color: "warning" | "success" | "error" | "muted") =>
    selected ? ("accent" as const) : color;
  if (snapshot.status === "running") {
    return theme.fg(tone("warning"), spinnerFrame(now));
  }
  if (snapshot.status === "done") {
    return theme.fg(tone("success"), "✓");
  }
  if (snapshot.outcome === "interrupted") {
    return theme.fg(tone("muted"), "■");
  }
  return theme.fg(tone("error"), "✕");
}

function selectShownDetailRows(
  visible: readonly SubagentSnapshot[],
  budget: number,
): SubagentSnapshot[] {
  if (visible.length <= budget) return [...visible];
  const running = visible.filter((s) => s.status === "running");
  const settled = visible.filter((s) => s.status !== "running");
  return [...running, ...settled].slice(0, budget);
}

function formatCtxAlert(
  snapshot: SubagentSnapshot,
  theme: Pick<Theme, "fg">,
): { text: string; severity: "warning" | "error" } | undefined {
  const percent = contextPercent(snapshot.usage);
  if (percent === undefined || percent < CTX_WARN_PERCENT) return undefined;
  const severity = percent >= CTX_ERROR_PERCENT ? "error" : "warning";
  return {
    text: theme.fg(severity, `${percent}% ctx`),
    severity,
  };
}

/**
 * Below-editor live subagent monitor & manager entry.
 *
 * Height discipline:
 * - 1 subagent: single compact row showing title + live activity + elapsed.
 * - >=2 subagents while running: 1 header + up to `computeSubagentDetailRows(rows)`
 *   pure-indented detail rows; overflow count merges into the header (`… N more`).
 * - Once all subagents settle (or while `/subagents` overlay is open, or on very
 *   short/narrow terminals): collapses cleanly to 1 summary row.
 */
export class SubagentStripWidget {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly strip: BelowEditorStripState;
  private readonly getEntry: () => SubagentStripEntry | undefined;
  private readonly thinkingCache = new Map<string, ThinkingHintState>();

  constructor(
    tui: TUI,
    theme: Theme,
    strip: BelowEditorStripState,
    getEntry: () => SubagentStripEntry | undefined,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.strip = strip;
    this.getEntry = getEntry;
    this.syncSpinner();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.thinkingCache.clear();
  }

  invalidate() {
    this.syncSpinner();
  }

  private syncSpinner() {
    const entry = this.getEntry();
    const hasRunning = (entry?.counts.running ?? 0) > 0;
    if (hasRunning) {
      if (this.timer) return;
      const timer = setInterval(() => {
        if (this.timer !== timer) return;
        if ((this.getEntry()?.counts.running ?? 0) === 0) {
          clearInterval(timer);
          this.timer = undefined;
        }
        this.tui.requestRender();
      }, SUBAGENT_STRIP_INTERVAL_MS);
      this.timer = timer;
      timer.unref?.();
      return;
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  render(width: number): string[] {
    this.syncSpinner();
    const entry = this.getEntry();
    if (!entry || width <= 0) return [];

    // Reserve 1 trailing column to avoid auto-wrap / ghosting on ambiguous-width glyphs.
    const safeWidth = Math.max(1, width - 1);
    const now = Date.now();
    const hint = this.strip.focused ? "enter open · ↑ back" : "↓ to manage";

    // Prune thinking cache entries for subagents no longer visible.
    if (this.thinkingCache.size > 0) {
      const activeIds = new Set(entry.visible.map((s) => s.id));
      for (const id of this.thinkingCache.keys()) {
        if (!activeIds.has(id)) this.thinkingCache.delete(id);
      }
    }

    // 1. Single subagent: compact 1-line row WITH live activity.
    if (entry.visible.length <= 1) {
      return [this.renderSingleRow(entry.snapshot, safeWidth, now, hint)];
    }

    const detailBudget =
      entry.compact ||
      entry.counts.running === 0 ||
      safeWidth < NARROW_SINGLE_LINE_WIDTH
        ? 0
        : computeSubagentDetailRows(this.tui.terminal?.rows);

    // 2. Multi-subagent collapsed (settled batch, dashboard open, or tiny terminal).
    if (detailBudget === 0) {
      return [this.renderHeaderRow(entry, 0, safeWidth, now, hint)];
    }

    // 3. Multi-subagent expanded live monitor.
    const shown = selectShownDetailRows(entry.visible, detailBudget);
    const overflowCount = Math.max(0, entry.visible.length - shown.length);
    const lines = [
      this.renderHeaderRow(entry, overflowCount, safeWidth, now, hint),
    ];

    // Keep title column width stable across all visible rows in the batch.
    const maxTitleW = entry.visible.reduce(
      (max, snap) =>
        Math.max(max, visibleWidth(normalizeSubagentTitle(snap.title, snap.id))),
      0,
    );
    const titleCap =
      safeWidth < NARROW_COMPACT_HEADER_WIDTH
        ? 8
        : Math.min(18, Math.floor(safeWidth * 0.22));
    const titleColWidth = Math.max(8, Math.min(maxTitleW, titleCap));

    for (const snap of shown) {
      lines.push(this.renderDetailRow(snap, titleColWidth, safeWidth, now));
    }
    return lines;
  }

  private renderSingleRow(
    snapshot: SubagentSnapshot,
    safeWidth: number,
    now: number,
    hint: string,
  ): string {
    const glyph = this.strip.focused
      ? this.theme.fg("accent", "❯")
      : subagentStatusGlyph(snapshot, this.theme, now);
    const rawTitle = normalizeSubagentTitle(snapshot.title, snapshot.id);
    const ctxAlert = formatCtxAlert(snapshot, this.theme);
    const showCtxOnRight = Boolean(
      ctxAlert && safeWidth >= NARROW_COMPACT_HEADER_WIDTH,
    );

    const rightParts: string[] = [];
    if (showCtxOnRight && ctxAlert) {
      rightParts.push(ctxAlert.text);
    }
    rightParts.push(this.theme.fg("muted", formatElapsed(snapshot)));
    rightParts.push(this.theme.fg("dim", hint));
    const right = rightParts.join(this.theme.fg("dim", " · "));

    const boundedRight = truncateToWidth(
      right,
      Math.max(0, safeWidth - 4),
      "…",
    );
    const rightWidth = visibleWidth(boundedRight);
    const leftBudget = Math.max(0, safeWidth - rightWidth - 2);

    const prefix = ` ${glyph} `;
    const prefixW = visibleWidth(prefix);
    const titleTone = this.strip.focused
      ? "accent"
      : !showCtxOnRight && ctxAlert
        ? ctxAlert.severity
        : "text";

    const remainingForTitleAndAct = Math.max(0, leftBudget - prefixW);
    const activity = describeSubagentActivity(snapshot, now, this.thinkingCache);

    let left: string;
    if (remainingForTitleAndAct >= 24) {
      const titleCap = Math.min(20, Math.floor(remainingForTitleAndAct * 0.4));
      const clippedTitle = truncateToWidth(rawTitle, titleCap, "…");
      const styledTitle = this.strip.focused
        ? this.theme.bold(this.theme.fg("accent", clippedTitle))
        : this.theme.fg(titleTone, clippedTitle);
      const sep = this.theme.fg("dim", " · ");
      const actBudget = Math.max(
        0,
        remainingForTitleAndAct - visibleWidth(clippedTitle) - 3,
      );
      const styledAct = formatSubagentActivity(activity, this.theme, actBudget);
      left = styledAct
        ? `${prefix}${styledTitle}${sep}${styledAct}`
        : `${prefix}${styledTitle}`;
    } else {
      const clippedTitle = truncateToWidth(
        rawTitle,
        remainingForTitleAndAct,
        "…",
      );
      const styledTitle = this.strip.focused
        ? this.theme.bold(this.theme.fg("accent", clippedTitle))
        : this.theme.fg(titleTone, clippedTitle);
      left = `${prefix}${styledTitle}`;
    }

    const gap = Math.max(1, safeWidth - visibleWidth(left) - rightWidth);
    return truncateToWidth(left + " ".repeat(gap) + boundedRight, safeWidth, "");
  }

  private renderHeaderRow(
    entry: SubagentStripEntry,
    overflowCount: number,
    safeWidth: number,
    now: number,
    hint: string,
  ): string {
    const { snapshot, counts } = entry;
    const glyph = this.strip.focused
      ? this.theme.fg("accent", "❯")
      : counts.running > 0
        ? this.theme.fg("warning", spinnerFrame(now))
        : counts.failed > 0
          ? this.theme.fg("error", "✕")
          : this.theme.fg("success", "✓");

    const label = this.strip.focused
      ? this.theme.bold(this.theme.fg("accent", "subagents"))
      : this.theme.fg("text", "subagents");
    const left = ` ${glyph} ${label}`;

    const narrow = safeWidth < NARROW_COMPACT_HEADER_WIDTH;
    const donePart = counts.done > 0 ? `${counts.done} done` : undefined;
    const failedPart =
      counts.failed > 0 ? `${counts.failed} failed` : undefined;
    const overflowPart =
      overflowCount > 0 ? `… ${overflowCount} more` : undefined;

    let activityParts: (string | undefined)[];
    if (counts.running > 0) {
      activityParts = narrow
        ? [`${counts.running} running`, overflowPart]
        : [`${counts.running} running`, failedPart, donePart, overflowPart];
    } else if (counts.failed > 0) {
      activityParts = narrow ? [failedPart] : [failedPart, donePart];
    } else {
      activityParts = [donePart];
    }

    const emphasis =
      counts.running > 0
        ? undefined
        : counts.failed > 0
          ? ("error" as const)
          : statusColor(snapshot.status);

    const right = renderNavigationMetrics(
      this.theme,
      activityParts,
      hint,
      emphasis,
    );
    return fitNavigationSides(left, right, safeWidth);
  }

  private renderDetailRow(
    snapshot: SubagentSnapshot,
    titleColWidth: number,
    safeWidth: number,
    now: number,
  ): string {
    const glyph = subagentStatusGlyph(snapshot, this.theme, now);
    const prefix = `   ${glyph} `;
    const prefixW = visibleWidth(prefix);

    const elapsedStr = formatElapsed(snapshot);
    const ctxAlert = formatCtxAlert(snapshot, this.theme);
    const showCtxOnRight = Boolean(
      ctxAlert && safeWidth >= NARROW_COMPACT_HEADER_WIDTH,
    );

    const right = showCtxOnRight && ctxAlert
      ? `${ctxAlert.text}${this.theme.fg("dim", " · ")}${this.theme.fg("muted", elapsedStr)}`
      : this.theme.fg("muted", elapsedStr);
    const rightW = visibleWidth(right);

    const rawTitle = normalizeSubagentTitle(snapshot.title, snapshot.id);
    const clippedTitle = truncateToWidth(rawTitle, titleColWidth, "…");
    const titlePad = Math.max(0, titleColWidth - visibleWidth(clippedTitle));

    const titleTone = this.strip.focused
      ? "accent"
      : !showCtxOnRight && ctxAlert
        ? ctxAlert.severity
        : snapshot.status === "running"
          ? "text"
          : "muted";
    const titleCell =
      this.theme.fg(titleTone, clippedTitle) + " ".repeat(titlePad);

    const colGap = safeWidth < NARROW_COMPACT_HEADER_WIDTH ? 1 : 2;
    const activityBudget = Math.max(
      0,
      safeWidth - prefixW - titleColWidth - colGap - rightW - colGap,
    );
    const activity = describeSubagentActivity(snapshot, now, this.thinkingCache);
    const activityStr =
      activityBudget > 0
        ? formatSubagentActivity(activity, this.theme, activityBudget)
        : "";

    const leftPart = activityStr
      ? `${prefix}${titleCell}${" ".repeat(colGap)}${activityStr}`
      : `${prefix}${titleCell}`;
    const tailGap = Math.max(1, safeWidth - visibleWidth(leftPart) - rightW);

    return truncateToWidth(
      leftPart + " ".repeat(tailGap) + right,
      safeWidth,
      "",
    );
  }
}
