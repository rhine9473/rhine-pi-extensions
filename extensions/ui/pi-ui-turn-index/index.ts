/**
 * Conversation turn index rail for Pi fullscreen TUI.
 *
 * When scrolling up through history (>= 3 turns, taller than one viewport, width >= 80),
 * renders a subtle 1-column tick rail in the rightmost column (col = cols - 1).
 * Hovering a tick reveals a compact fisheye wave and translucent 1px rounded preview card;
 * clicking jumps straight to that turn, dragging scrubs live, wheel steps turn-by-turn,
 * and clicking the origin marker (`◂`) toggles back to where you came from.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  isKeyRelease,
  Key,
  matchesKey,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

const MIN_TURNS_TO_SHOW = 3;
const MIN_TERM_WIDTH = 80;
const MIN_VIEWPORT_HEIGHT = 6;
const HOVER_OPEN_DELAY_MS = 100;
const FALLBACK_IDLE_HIDE_MS = 650;
const WHEEL_BURST_MS = 500;
const SGR_RESET = "\x1b[0m";

function isMultiplexerEnv(): boolean {
  const term = process.env.TERM?.toLowerCase() ?? "";
  return (
    process.env.TMUX !== undefined ||
    process.env.ZELLIJ !== undefined ||
    process.env.STY !== undefined ||
    term.startsWith("tmux") ||
    term.startsWith("screen")
  );
}

export interface TurnIndexItem {
  readonly kind: "turn";
  readonly turnNumber: number;
  readonly startRow: number;
  readonly endRow: number;
  readonly promptText: string;
  readonly replySummary: string;
  readonly timestamp?: number;
  readonly durationMs?: number;
  readonly isError: boolean;
  readonly isStreaming: boolean;
  readonly toolCount: number;
}

export interface CompactionIndexItem {
  readonly kind: "compaction";
  readonly startRow: number;
  readonly endRow: number;
  readonly tokensBefore?: number;
  readonly summary?: string;
}

export type IndexItem = TurnIndexItem | CompactionIndexItem;

export interface RailSlot {
  readonly row: number;
  readonly itemIndex: number;
  readonly item: IndexItem;
}

export interface RailLayout {
  readonly slots: readonly RailSlot[];
  readonly rowToSlot: ReadonlyMap<number, RailSlot>;
}

export interface ScrollOrigin {
  readonly scrollTop: number;
  readonly wasFollowingEnd: boolean;
  readonly itemIndex: number;
}

type ChildLinesEntry =
  | { readonly kind: "lines"; readonly lines: readonly string[] }
  | { readonly kind: "nested"; readonly childLines: ChildLinesCache };

interface ChildLinesCache {
  readonly width: number;
  readonly children: readonly unknown[];
  // Pi <= 1.10.0 stores rendered child arrays in `parts`; Pi >= 1.11.0 uses `entries`.
  readonly parts?: readonly (readonly string[])[];
  readonly entries?: readonly ChildLinesEntry[];
  readonly lines?: readonly string[];
  readonly height?: number;
}

interface ContainerLike {
  readonly children?: readonly unknown[];
  readonly childLines?: ChildLinesCache;
}

export interface ScrollViewLike {
  readonly child?: ContainerLike;
  readonly scrollTop: number;
  readonly contentHeight?: number;
  readonly viewportHeight: number;
  readonly isFollowingEnd: boolean;
  scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void;
  scrollToEnd(): void;
}

interface ViewportTuiLike extends TUI {
  getPrimaryScrollView(): ScrollViewLike;
  isOverlayFocused(): boolean;
  getFocusedComponent?(): unknown;
  requestViewRender?(): void;
  addInputListener?(listener: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
  dispatchMouseToOverlay?(event: TuiMouseEvent): { hit: boolean; result?: unknown };
}

function isMainChatFocused(tui: ViewportTuiLike): boolean {
  if (tui.isOverlayFocused?.()) return false;
  if (typeof tui.getFocusedComponent !== "function") return true;
  const focused = tui.getFocusedComponent() as { getText?: unknown } | null | undefined;
  return focused == null || typeof focused.getText === "function";
}

export function isViewportTui(tui: unknown): tui is ViewportTuiLike {
  if (!tui || typeof tui !== "object") return false;
  const candidate = tui as Partial<ViewportTuiLike>;
  return (
    typeof candidate.getPrimaryScrollView === "function" &&
    typeof candidate.showOverlay === "function" &&
    typeof candidate.isOverlayFocused === "function"
  );
}

function sanitizeInline(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatClock(timestamp: number | undefined): string | undefined {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return undefined;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatDuration(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 1000) return undefined;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function wrapDisplayLines(text: string, maxWidth: number, maxLines: number): string[] {
  const clean = sanitizeInline(text);
  if (!clean || maxWidth < 2 || maxLines < 1) return [];
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;
  const chars = Array.from(clean);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const w = visibleWidth(ch);
    if (currentWidth + w > maxWidth) {
      if (lines.length === maxLines - 1) {
        const ellipsis = "…";
        let trimmed = current;
        while (trimmed.length > 0 && visibleWidth(trimmed) + 1 > maxWidth) {
          trimmed = trimmed.slice(0, -1);
        }
        lines.push(`${trimmed.trimEnd()}${ellipsis}`);
        return lines;
      }
      lines.push(current.trimEnd());
      current = ch === " " ? "" : ch;
      currentWidth = current ? visibleWidth(current) : 0;
      continue;
    }
    current += ch;
    currentWidth += w;
  }
  if (current.trim().length > 0) {
    lines.push(current.trimEnd());
  }
  return lines.slice(0, maxLines);
}

function padToWidth(text: string, targetWidth: number): string {
  const clipped = visibleWidth(text) > targetWidth ? truncateToWidth(text, targetWidth, "…") : text;
  const w = visibleWidth(clipped);
  return w >= targetWidth ? clipped : `${clipped}${" ".repeat(targetWidth - w)}`;
}

function isUserMessageNode(node: unknown): node is {
  text: string;
  timestamp?: number;
  outputPad?: number;
  markdownTransformers?: unknown;
} {
  if (!node || typeof node !== "object") return false;
  const obj = node as Record<string, unknown>;
  if (obj.constructor?.name === "UserMessageComponent" && typeof obj.text === "string") return true;
  return (
    typeof obj.text === "string" &&
    "markdownTransformers" in obj &&
    "outputPad" in obj &&
    !("lastMessage" in obj) &&
    !("message" in obj)
  );
}

function isAssistantMessageNode(node: unknown): node is {
  lastMessage?: {
    content?: readonly Record<string, unknown>[];
    stopReason?: string;
    timestamp?: number;
  };
  isStreaming?: boolean;
  timestamp?: number;
} {
  if (!node || typeof node !== "object") return false;
  const obj = node as Record<string, unknown>;
  if (obj.constructor?.name === "AssistantMessageComponent") return true;
  return "lastMessage" in obj && "contentContainer" in obj;
}

function isCompactionNode(node: unknown): node is {
  message?: {
    tokensBefore?: number;
    summary?: string;
  };
} {
  if (!node || typeof node !== "object") return false;
  const obj = node as Record<string, unknown>;
  if (obj.constructor?.name === "CompactionSummaryMessageComponent") return true;
  const msg = obj.message as Record<string, unknown> | undefined;
  return Boolean(msg && typeof msg.tokensBefore === "number" && typeof msg.summary === "string");
}

function isTurnTimeNode(node: unknown): node is {
  entry?: {
    customType?: string;
    data?: { ms?: number; outcome?: string };
  };
} {
  if (!node || typeof node !== "object") return false;
  const obj = node as { entry?: { customType?: unknown; data?: { ms?: unknown } } };
  return (
    obj.entry?.customType === "turn-time" &&
    typeof obj.entry.data?.ms === "number" &&
    Number.isFinite(obj.entry.data.ms)
  );
}

function extractFirstParagraph(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/);
  for (const para of paragraphs) {
    const cleaned = sanitizeInline(para.replace(/^#{1,6}\s+/, ""));
    if (cleaned) return cleaned;
  }
  return sanitizeInline(trimmed);
}

function summarizeTurnAssistantParts(
  texts: readonly string[],
  toolNames: readonly string[],
  isStreaming: boolean,
  isError: boolean,
): string {
  for (let i = texts.length - 1; i >= 0; i--) {
    const candidate = extractFirstParagraph(texts[i]!);
    if (candidate) return candidate;
  }
  if (toolNames.length > 0) {
    const uniq: string[] = [];
    for (const name of toolNames) {
      if (!uniq.includes(name)) uniq.push(name);
    }
    const preview = uniq.slice(0, 4).join(", ") + (uniq.length > 4 ? ` +${uniq.length - 4}` : "");
    return `${toolNames.length} 次工具调用：${preview}`;
  }
  if (isStreaming) return "正在回复…";
  if (isError) return "回复中断或出错";
  return "";
}

function collectCacheKeys(rootChildLines: ChildLinesCache): (ChildLinesCache | undefined)[] {
  const keys: (ChildLinesCache | undefined)[] = [rootChildLines];
  if (Array.isArray(rootChildLines.entries)) {
    for (let i = 0; i < rootChildLines.entries.length; i++) {
      const entry = rootChildLines.entries[i];
      if (entry?.kind === "nested" && entry.childLines) {
        keys.push(entry.childLines);
      } else {
        const child = rootChildLines.children[i];
        if (child && typeof child === "object" && (child as ContainerLike).childLines) {
          keys.push((child as ContainerLike).childLines);
        }
      }
    }
    return keys;
  }
  for (const child of rootChildLines.children) {
    if (child && typeof child === "object" && (child as ContainerLike).childLines) {
      keys.push((child as ContainerLike).childLines);
    }
  }
  return keys;
}

function walkChildLines(
  cl: ChildLinesCache | undefined,
  baseRow: number,
  visit: (child: unknown, startRow: number, height: number) => boolean,
): number {
  if (!cl || !Array.isArray(cl.children)) return baseRow;
  let row = baseRow;
  if (Array.isArray(cl.entries)) {
    for (let i = 0; i < cl.children.length; i++) {
      const child = cl.children[i];
      const entry = cl.entries[i];
      if (entry?.kind === "nested") {
        const nested = entry.childLines;
        const height = typeof nested?.height === "number" ? nested.height : 0;
        const consumed = visit(child, row, height);
        if (!consumed && nested) {
          walkChildLines(nested, row, visit);
        }
        row += height;
      } else {
        const height = entry?.kind === "lines" && Array.isArray(entry.lines) ? entry.lines.length : 0;
        const consumed = visit(child, row, height);
        if (!consumed && child && typeof child === "object" && (child as ContainerLike).childLines) {
          walkChildLines((child as ContainerLike).childLines, row, visit);
        }
        row += height;
      }
    }
    return row;
  }
  if (!Array.isArray(cl.parts)) return baseRow;
  for (let i = 0; i < cl.children.length; i++) {
    const child = cl.children[i];
    const part = cl.parts[i];
    const height = Array.isArray(part) ? part.length : 0;
    const consumed = visit(child, row, height);
    if (!consumed && child && typeof child === "object" && (child as ContainerLike).childLines) {
      walkChildLines((child as ContainerLike).childLines, row, visit);
    }
    row += height;
  }
  return row;
}

export interface ExtractedIndex {
  readonly items: readonly IndexItem[];
  readonly turnCount: number;
  readonly totalHeight: number;
  readonly cacheKeys: readonly (ChildLinesCache | undefined)[];
}

/**
 * Walk the live ScrollView's rendered Container tree (`childLines.entries` on Pi >= 1.11.0,
 * `childLines.parts` on older Pi) so turn row numbers match the screen 1:1 after compaction,
 * skill expansion, `!` bash outputs, or `/tree` branch switches.
 */
export function extractIndexFromScrollView(scrollView: ScrollViewLike): ExtractedIndex {
  const root = scrollView.child;
  if (!root?.childLines) {
    return { items: [], turnCount: 0, totalHeight: 0, cacheKeys: [] };
  }

  const cacheKeys = collectCacheKeys(root.childLines);

  interface MutableTurn {
    kind: "turn";
    turnNumber: number;
    startRow: number;
    endRow: number;
    promptText: string;
    timestamp?: number;
    lastAssistantTs?: number;
    turnTimeMs?: number;
    texts: string[];
    toolNames: string[];
    isError: boolean;
    isStreaming: boolean;
  }

  const rawItems: (MutableTurn | CompactionIndexItem)[] = [];
  let turnNumber = 0;
  let activeTurn: MutableTurn | undefined;

  const totalHeight = walkChildLines(root.childLines, 0, (child, startRow, height) => {
    if (isCompactionNode(child)) {
      activeTurn = undefined;
      rawItems.push({
        kind: "compaction",
        startRow,
        endRow: startRow + height,
        tokensBefore: child.message?.tokensBefore,
        summary: child.message?.summary,
      });
      return true;
    }

    if (isUserMessageNode(child)) {
      turnNumber += 1;
      activeTurn = {
        kind: "turn",
        turnNumber,
        startRow,
        endRow: startRow + height,
        promptText: child.text,
        timestamp: typeof child.timestamp === "number" ? child.timestamp : undefined,
        texts: [],
        toolNames: [],
        isError: false,
        isStreaming: false,
      };
      rawItems.push(activeTurn);
      return true;
    }

    if (isAssistantMessageNode(child) && activeTurn) {
      activeTurn.endRow = Math.max(activeTurn.endRow, startRow + height);
      if (child.isStreaming) activeTurn.isStreaming = true;
      const msg = child.lastMessage;
      if (msg) {
        if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          activeTurn.isError = true;
        } else if (msg.stopReason === "stop" || msg.stopReason === "toolUse") {
          activeTurn.isError = false;
        }
        if (typeof msg.timestamp === "number" && msg.timestamp > 0) {
          activeTurn.lastAssistantTs = msg.timestamp;
        }
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              activeTurn.texts.push(block.text);
            } else if (block.type === "toolCall" && typeof block.name === "string" && block.name) {
              activeTurn.toolNames.push(block.name);
            }
          }
        }
      } else if (typeof child.timestamp === "number" && child.timestamp > 0) {
        activeTurn.lastAssistantTs = child.timestamp;
      }
      return true;
    }

    if (isTurnTimeNode(child) && activeTurn) {
      activeTurn.turnTimeMs = child.entry!.data!.ms;
      activeTurn.endRow = Math.max(activeTurn.endRow, startRow + height);
      return true;
    }

    if (activeTurn && height > 0) {
      activeTurn.endRow = Math.max(activeTurn.endRow, startRow + height);
    }
    return false;
  });

  const items: IndexItem[] = rawItems.map((entry, idx) => {
    const nextStart = rawItems[idx + 1]?.startRow ?? totalHeight;
    if (entry.kind === "compaction") {
      return {
        ...entry,
        endRow: Math.max(entry.endRow, nextStart),
      };
    }
    const fallbackDurationMs =
      entry.timestamp && entry.lastAssistantTs && entry.lastAssistantTs >= entry.timestamp
        ? entry.lastAssistantTs - entry.timestamp
        : undefined;
    const durationMs = entry.turnTimeMs ?? fallbackDurationMs;
    return {
      kind: "turn",
      turnNumber: entry.turnNumber,
      startRow: entry.startRow,
      endRow: Math.max(entry.endRow, nextStart),
      promptText: entry.promptText,
      replySummary: summarizeTurnAssistantParts(
        entry.texts,
        entry.toolNames,
        entry.isStreaming,
        entry.isError,
      ),
      timestamp: entry.timestamp,
      durationMs,
      isError: entry.isError,
      isStreaming: entry.isStreaming,
      toolCount: entry.toolNames.length,
    };
  });

  return { items, turnCount: turnNumber, totalHeight, cacheKeys };
}

export function findActiveItemIndex(
  items: readonly IndexItem[],
  scrollTop: number,
  viewportHeight: number,
): number {
  if (items.length === 0) return -1;
  const anchor = scrollTop + Math.min(3, Math.max(0, Math.floor(viewportHeight / 4)));
  let active = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.startRow <= anchor) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

export function layoutRailSlots(
  items: readonly IndexItem[],
  viewportHeight: number,
  activeItemIndex: number,
  undoItemIndex: number,
): RailLayout {
  const rowToSlot = new Map<number, RailSlot>();
  if (items.length === 0 || viewportHeight <= 0) {
    return { slots: [], rowToSlot };
  }

  const topPad = viewportHeight >= 10 ? 1 : 0;
  const bottomPad = viewportHeight >= 10 ? 1 : 0;
  const usable = Math.max(1, viewportHeight - topPad - bottomPad);
  const slots: RailSlot[] = [];

  if (items.length * 2 - 1 <= usable) {
    // Sparse: 1 empty row between ticks, vertically centered.
    const span = items.length * 2 - 1;
    const startRow = topPad + Math.floor((usable - span) / 2);
    for (let i = 0; i < items.length; i++) {
      const slot: RailSlot = { row: startRow + i * 2, itemIndex: i, item: items[i]! };
      slots.push(slot);
      rowToSlot.set(slot.row, slot);
    }
  } else if (items.length <= usable) {
    // Dense: 1 tick per row, vertically centered.
    const startRow = topPad + Math.floor((usable - items.length) / 2);
    for (let i = 0; i < items.length; i++) {
      const slot: RailSlot = { row: startRow + i, itemIndex: i, item: items[i]! };
      slots.push(slot);
      rowToSlot.set(slot.row, slot);
    }
  } else {
    // Bucketed: compress evenly across usable rows while preserving active & undo representatives.
    for (let r = 0; r < usable; r++) {
      const bucketStart = Math.floor((r * items.length) / usable);
      const bucketEnd = Math.max(bucketStart + 1, Math.floor(((r + 1) * items.length) / usable));
      let pick = r === usable - 1 ? items.length - 1 : bucketStart;
      if (activeItemIndex >= bucketStart && activeItemIndex < bucketEnd) {
        pick = activeItemIndex;
      } else if (undoItemIndex >= bucketStart && undoItemIndex < bucketEnd) {
        pick = undoItemIndex;
      }
      const slot: RailSlot = { row: topPad + r, itemIndex: pick, item: items[pick]! };
      slots.push(slot);
      rowToSlot.set(slot.row, slot);
    }
  }

  return { slots, rowToSlot };
}

export function findNearestSlot(layout: RailLayout, row: number): RailSlot | undefined {
  const exact = layout.rowToSlot.get(row);
  if (exact) return exact;
  let best: RailSlot | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const slot of layout.slots) {
    const dist = Math.abs(slot.row - row);
    if (dist < bestDist) {
      bestDist = dist;
      best = slot;
    }
  }
  return best;
}

export function resolveDragSlot(
  items: readonly IndexItem[],
  layout: RailLayout,
  screenY: number,
  viewportHeight: number,
): RailSlot | undefined {
  if (items.length === 0) return undefined;
  // In non-bucketed mode (every item already has its own tick), snap to nearest tick.
  if (items.length <= layout.slots.length) {
    return findNearestSlot(layout, screenY);
  }
  // In bucketed mode, map Y proportionally across all items so scrubbing reaches every turn.
  const topPad = viewportHeight >= 10 ? 1 : 0;
  const bottomPad = viewportHeight >= 10 ? 1 : 0;
  const usable = Math.max(1, viewportHeight - topPad - bottomPad);
  const minRow = topPad;
  const maxRow = topPad + usable - 1;
  const clampedRow = Math.max(minRow, Math.min(maxRow, screenY));
  const ratio = usable > 1 ? (clampedRow - minRow) / (usable - 1) : 0;
  const itemIndex = Math.max(0, Math.min(items.length - 1, Math.round(ratio * (items.length - 1))));
  return {
    row: clampedRow,
    itemIndex,
    item: items[itemIndex]!,
  };
}

export function getBottomAnchorRow(viewportHeight: number): number {
  return viewportHeight >= 10 ? viewportHeight - 1 : -1;
}

function hasStreamingTurn(items: readonly IndexItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "turn") return item.isStreaming;
  }
  return false;
}

export function renderRailLines(
  layout: RailLayout,
  viewportHeight: number,
  activeItemIndex: number,
  undoItemIndex: number,
  scrollTop: number,
  theme: Theme,
  hasStreaming = false,
): string[] {
  const lines: string[] = [];
  const viewEnd = scrollTop + viewportHeight;
  const bottomRow = getBottomAnchorRow(viewportHeight);
  for (let r = 0; r < viewportHeight; r++) {
    const slot = layout.rowToSlot.get(r);
    if (!slot) {
      if (r === bottomRow) {
        lines.push(theme.fg(hasStreaming ? "accent" : "dim", "▾"));
      } else {
        lines.push(" ");
      }
      continue;
    }
    const { item, itemIndex } = slot;
    if (itemIndex === activeItemIndex) {
      lines.push(theme.fg(item.kind === "turn" && item.isError ? "error" : "accent", "━"));
      continue;
    }
    if (itemIndex === undoItemIndex) {
      lines.push(theme.fg("warning", "◂"));
      continue;
    }
    if (item.kind === "compaction") {
      lines.push(theme.fg("dim", "┄"));
      continue;
    }
    if (item.isError) {
      lines.push(theme.fg("error", "─"));
      continue;
    }
    const inViewport = item.endRow > scrollTop && item.startRow < viewEnd;
    lines.push(theme.fg(inViewport ? "muted" : "dim", "─"));
  }
  return lines;
}

export function renderPreviewCardLines(
  item: IndexItem,
  totalTurns: number,
  cardWidth: number,
  isUndoSlot: boolean,
  theme: Theme,
): string[] {
  const innerWidth = Math.max(12, cardWidth - 2);
  const contentWidth = Math.max(8, innerWidth - 2);
  const b = (s: string) => theme.fg("borderMuted", s);
  const side = b("│");

  let headerLeft: string;
  let headerRight = "";
  const bodyLines: string[] = [];

  if (item.kind === "compaction") {
    headerLeft = ` ${theme.fg("muted", "┄ 已压缩")} `;
    if (typeof item.tokensBefore === "number") {
      headerRight = ` ${item.tokensBefore.toLocaleString()} tok `;
    }
    const desc = item.summary
      ? wrapDisplayLines(item.summary, contentWidth, 3)
      : ["之前的较早对话已压缩折叠为摘要。"];
    for (const line of desc) {
      bodyLines.push(theme.fg("muted", line));
    }
  } else {
    const clock = formatClock(item.timestamp);
    const label = clock ? `#${item.turnNumber}/${totalTurns} · ${clock}` : `#${item.turnNumber}/${totalTurns}`;
    headerLeft = ` ${theme.fg(item.isError ? "error" : "accent", label)} `;
    const rightMeta: string[] = [];
    if (item.toolCount > 0) rightMeta.push(`${item.toolCount} 工具`);
    const dur = formatDuration(item.durationMs);
    if (dur) rightMeta.push(dur);
    else if (item.isStreaming) rightMeta.push("回复中…");
    if (rightMeta.length > 0) headerRight = ` ${rightMeta.join(" · ")} `;

    const promptLines = wrapDisplayLines(item.promptText || "(空消息)", contentWidth, 2);
    for (const line of promptLines) {
      bodyLines.push(theme.bold(theme.fg("text", line)));
    }
    const replyLines = wrapDisplayLines(item.replySummary, contentWidth, 3);
    for (const line of replyLines) {
      bodyLines.push(theme.fg("muted", line));
    }
  }

  const rightSuffix = headerRight ? `${theme.fg("dim", headerRight)}${b("─")}` : "";
  const rightSuffixWidth = headerRight ? visibleWidth(headerRight) + 1 : 0;
  const maxLeft = Math.max(4, innerWidth - rightSuffixWidth - 2);
  const clippedLeft =
    visibleWidth(headerLeft) > maxLeft ? truncateToWidth(headerLeft, maxLeft, "…") : headerLeft;
  const fillCount = Math.max(1, innerWidth - visibleWidth(clippedLeft) - rightSuffixWidth - 1);
  const topLine = `${b("╭─")}${clippedLeft}${b("─".repeat(fillCount))}${rightSuffix}${b("╮")}`;

  const footerLabel = isUndoSlot ? " 点击回到原处 " : " 点击跳转 · 拖动预览 ";
  const clippedFooter =
    visibleWidth(footerLabel) > innerWidth - 2
      ? truncateToWidth(footerLabel, Math.max(4, innerWidth - 2), "…")
      : footerLabel;
  const footerFill = Math.max(1, innerWidth - visibleWidth(clippedFooter) - 1);
  const bottomLine = `${b("╰─")}${theme.fg("dim", clippedFooter)}${b("─".repeat(footerFill))}${b("╯")}`;

  const framedBody = bodyLines.map(
    (line) => `${side} ${padToWidth(line, contentWidth)}${SGR_RESET} ${side}`,
  );
  return [topLine, ...framedBody, bottomLine];
}

export function renderPreviewWithFisheye(params: {
  item: IndexItem;
  totalTurns: number;
  hoveredSlot: RailSlot;
  layout: RailLayout;
  overlayTopRow: number;
  cardWidth: number;
  activeItemIndex: number;
  undoItemIndex: number;
  theme: Theme;
  bottomAnchorRow?: number;
  hasStreaming?: boolean;
}): string[] {
  const {
    item,
    totalTurns,
    hoveredSlot,
    layout,
    overlayTopRow,
    cardWidth,
    activeItemIndex,
    undoItemIndex,
    theme,
    bottomAnchorRow = -1,
    hasStreaming = false,
  } = params;
  const isUndoSlot = hoveredSlot.itemIndex === undoItemIndex && undoItemIndex !== activeItemIndex;
  const cardLines = renderPreviewCardLines(item, totalTurns, cardWidth, isUndoSlot, theme);
  const totalWidth = 1 + cardWidth + 1 + 3; // 1 left breathing col + card + 1 gap + 3-col fisheye rail

  const hoveredSlotIdx = layout.slots.findIndex((s) => s.itemIndex === hoveredSlot.itemIndex);
  const slotPosByRow = new Map<number, number>();
  for (let i = 0; i < layout.slots.length; i++) {
    slotPosByRow.set(layout.slots[i]!.row, i);
  }

  return cardLines.map((cardLine, offset) => {
    const screenRow = overlayTopRow + offset;
    const slot = layout.rowToSlot.get(screenRow);
    let railSegment = "   ";
    if (slot) {
      const slotPos = slotPosByRow.get(screenRow) ?? -1;
      const dist = hoveredSlotIdx >= 0 && slotPos >= 0 ? Math.abs(slotPos - hoveredSlotIdx) : Math.abs(screenRow - hoveredSlot.row);
      if (dist === 0) {
        const color = slot.item.kind === "turn" && slot.item.isError ? "error" : "accent";
        railSegment = theme.fg(color, "━━━");
      } else if (dist === 1) {
        if (slot.itemIndex === undoItemIndex && slot.itemIndex !== activeItemIndex) {
          railSegment = ` ${theme.fg("warning", "◂─")}`;
        } else if (slot.item.kind === "compaction") {
          railSegment = ` ${theme.fg("dim", "┄┄")}`;
        } else {
          railSegment = ` ${theme.fg(slot.item.isError ? "error" : "muted", "──")}`;
        }
      } else if (slot.itemIndex === undoItemIndex && slot.itemIndex !== activeItemIndex) {
        railSegment = `  ${theme.fg("warning", "◂")}`;
      } else if (slot.item.kind === "compaction") {
        railSegment = `  ${theme.fg("dim", "┄")}`;
      } else {
        railSegment = `  ${theme.fg(slot.item.isError ? "error" : "dim", "─")}`;
      }
    } else if (bottomAnchorRow >= 0 && screenRow === bottomAnchorRow) {
      railSegment = `  ${theme.fg(hasStreaming ? "accent" : "dim", "▾")}`;
    }
    const line = ` ${padToWidth(cardLine, cardWidth)}${SGR_RESET} ${railSegment}`;
    return visibleWidth(line) > totalWidth ? truncateToWidth(line, totalWidth, "") : line;
  });
}

export function renderBottomPreviewWithFisheye(params: {
  layout: RailLayout;
  overlayTopRow: number;
  bottomAnchorRow: number;
  cardWidth: number;
  activeItemIndex: number;
  undoItemIndex: number;
  hasStreaming: boolean;
  theme: Theme;
}): string[] {
  const {
    layout,
    overlayTopRow,
    bottomAnchorRow,
    cardWidth,
    activeItemIndex,
    undoItemIndex,
    hasStreaming,
    theme,
  } = params;
  const innerWidth = Math.max(12, cardWidth - 2);
  const contentWidth = Math.max(8, innerWidth - 2);
  const b = (s: string) => theme.fg("borderMuted", s);
  const side = b("│");

  const title = hasStreaming
    ? ` ${theme.fg("accent", "▾ 正在生成回复")} `
    : ` ${theme.fg("accent", "▾ 回到最新")} `;
  const clippedTitle =
    visibleWidth(title) > innerWidth - 2
      ? truncateToWidth(title, Math.max(4, innerWidth - 2), "…")
      : title;
  const fillTop = Math.max(1, innerWidth - visibleWidth(clippedTitle) - 1);
  const topLine = `${b("╭─")}${clippedTitle}${b("─".repeat(fillTop))}${b("╮")}`;

  const bodyText = hasStreaming ? "点击跳到底部查看最新输出" : "点击跳到底部并恢复自动跟随";
  const bodyLine = `${side} ${padToWidth(theme.fg("muted", bodyText), contentWidth)}${SGR_RESET} ${side}`;
  const bottomLine = `${b(`╰${"─".repeat(innerWidth)}╯`)}`;

  const cardLines = [topLine, bodyLine, bottomLine];
  const totalWidth = 1 + cardWidth + 1 + 3;

  return cardLines.map((cardLine, offset) => {
    const screenRow = overlayTopRow + offset;
    let railSegment = "   ";
    if (screenRow === bottomAnchorRow) {
      railSegment = theme.fg("accent", "━━▾");
    } else {
      const slot = layout.rowToSlot.get(screenRow);
      if (slot) {
        if (slot.itemIndex === activeItemIndex) {
          railSegment = `  ${theme.fg(slot.item.kind === "turn" && slot.item.isError ? "error" : "accent", "━")}`;
        } else if (slot.itemIndex === undoItemIndex) {
          railSegment = `  ${theme.fg("warning", "◂")}`;
        } else if (slot.item.kind === "compaction") {
          railSegment = `  ${theme.fg("dim", "┄")}`;
        } else {
          railSegment = `  ${theme.fg(slot.item.isError ? "error" : "dim", "─")}`;
        }
      }
    }
    const line = ` ${padToWidth(cardLine, cardWidth)}${SGR_RESET} ${railSegment}`;
    return visibleWidth(line) > totalWidth ? truncateToWidth(line, totalWidth, "") : line;
  });
}

function sameCacheKeys(
  a: readonly (ChildLinesCache | undefined)[],
  b: readonly (ChildLinesCache | undefined)[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isMouseSequence(data: string): boolean {
  return data.startsWith("\x1b[<") || data.startsWith("\x1b[M");
}

export default function piUiTurnIndexExtension(pi: ExtensionAPI) {
  let teardownCurrent: (() => void) | undefined;
  let stepActiveTurn: ((delta: -1 | 1) => void) | undefined;

  const mount = (ctx: ExtensionContext) => {
    teardownCurrent?.();
    teardownCurrent = undefined;
    stepActiveTurn = undefined;
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    let disposed = false;
    let tuiRef: ViewportTuiLike | undefined;
    let themeRef: Theme | undefined;
    let closeRail: ((value: undefined) => void) | undefined;
    let previewHandle: OverlayHandle | undefined;
    let unsubInput: (() => void) | undefined;
    let restoreMouseLeaveObserver: (() => void) | undefined;
    let hasExactLeaveObserver = false;

    let cachedIndex: ExtractedIndex | undefined;
    let lastLayout: RailLayout = { slots: [], rowToSlot: new Map() };
    let lastActiveIndex = -1;
    let undoOrigin: ScrollOrigin | undefined;

    let hoveredSlot: RailSlot | undefined;
    let pendingHoverSlot: RailSlot | undefined;
    let hoveredBottom = false;
    let pendingHoverBottom = false;
    let hoverOpenTimer: ReturnType<typeof setTimeout> | undefined;
    let hoverHideTimer: ReturnType<typeof setTimeout> | undefined;
    let previewTopRow = 0;

    let dragging = false;
    let didDrag = false;
    let pressedUndo = false;
    let pressedBottom = false;
    let pressJumped = false;
    let gestureOrigin: ScrollOrigin | undefined;

    let lastWheelAt = 0;
    let wheelTargetIdx: number | undefined;
    let lastWheelScrollTop: number | undefined;

    const resetWheelBurst = () => {
      lastWheelAt = 0;
      wheelTargetIdx = undefined;
      lastWheelScrollTop = undefined;
    };

    const clearHoverTimers = () => {
      if (hoverOpenTimer) {
        clearTimeout(hoverOpenTimer);
        hoverOpenTimer = undefined;
      }
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = undefined;
      }
    };

    const requestRedraw = () => {
      if (!tuiRef || disposed) return;
      if (typeof tuiRef.requestViewRender === "function") tuiRef.requestViewRender();
      else tuiRef.requestRender();
    };

    const dismissPreview = () => {
      clearHoverTimers();
      pendingHoverSlot = undefined;
      pendingHoverBottom = false;
      resetWheelBurst();
      if (!hoveredSlot && !hoveredBottom) return;
      hoveredSlot = undefined;
      hoveredBottom = false;
      previewHandle?.setHidden(true);
      requestRedraw();
    };

    const scheduleIdleHide = () => {
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = undefined;
      }
      // When exact mouse-leave observation is active (Windows Terminal / native fullscreen),
      // keep the preview open as long as the pointer stays on the rail or card.
      if (dragging || (hasExactLeaveObserver && !isMultiplexerEnv())) return;
      hoverHideTimer = setTimeout(() => {
        hoverHideTimer = undefined;
        if (!dragging) dismissPreview();
      }, FALLBACK_IDLE_HIDE_MS);
      hoverHideTimer.unref?.();
    };

    const getFreshIndex = (scrollView: ScrollViewLike): ExtractedIndex => {
      const root = scrollView.child;
      if (cachedIndex && root?.childLines) {
        const currentKeys = collectCacheKeys(root.childLines);
        if (sameCacheKeys(cachedIndex.cacheKeys, currentKeys)) {
          return cachedIndex;
        }
      }
      cachedIndex = extractIndexFromScrollView(scrollView);
      return cachedIndex;
    };

    const canShowRail = (termWidth: number, _termHeight: number): ScrollViewLike | undefined => {
      if (disposed || !tuiRef) return undefined;
      if (termWidth < MIN_TERM_WIDTH) return undefined;
      if (tuiRef.isOverlayFocused()) return undefined;
      const scrollView = tuiRef.getPrimaryScrollView();
      if (!scrollView) return undefined;
      if (scrollView.isFollowingEnd) return undefined;
      if (scrollView.viewportHeight < MIN_VIEWPORT_HEIGHT) return undefined;
      const contentH = scrollView.contentHeight ?? getFreshIndex(scrollView).totalHeight;
      if (contentH <= scrollView.viewportHeight) return undefined;
      const index = getFreshIndex(scrollView);
      if (index.turnCount < MIN_TURNS_TO_SHOW) return undefined;
      return scrollView;
    };

    const refreshLayout = (scrollView: ScrollViewLike) => {
      const index = getFreshIndex(scrollView);
      lastActiveIndex = findActiveItemIndex(index.items, scrollView.scrollTop, scrollView.viewportHeight);
      const undoIdx = undoOrigin ? Math.min(undoOrigin.itemIndex, index.items.length - 1) : -1;
      lastLayout = layoutRailSlots(index.items, scrollView.viewportHeight, lastActiveIndex, undoIdx);
      return { index, undoIdx };
    };

    const jumpToSlot = (scrollView: ScrollViewLike, slot: RailSlot, recordUndo: boolean) => {
      const index = getFreshIndex(scrollView);
      const prevTop = scrollView.scrollTop;
      const prevFollowing = scrollView.isFollowingEnd;
      const prevItemIdx = findActiveItemIndex(index.items, prevTop, scrollView.viewportHeight);
      const targetRow = Math.max(0, slot.item.startRow - 1);
      if (recordUndo && Math.abs(targetRow - prevTop) > 1) {
        undoOrigin = {
          scrollTop: prevTop,
          wasFollowingEnd: prevFollowing,
          itemIndex: prevItemIdx,
        };
      }
      scrollView.scrollTo(targetRow, { disableFollow: true });
      refreshLayout(scrollView);
      requestRedraw();
    };

    const toggleUndo = (scrollView: ScrollViewLike) => {
      if (!undoOrigin) return;
      resetWheelBurst();
      const index = getFreshIndex(scrollView);
      const currentOrigin: ScrollOrigin = {
        scrollTop: scrollView.scrollTop,
        wasFollowingEnd: scrollView.isFollowingEnd,
        itemIndex: findActiveItemIndex(index.items, scrollView.scrollTop, scrollView.viewportHeight),
      };
      const dest = undoOrigin;
      undoOrigin = currentOrigin;
      if (dest.wasFollowingEnd) {
        dismissPreview();
        scrollView.scrollToEnd();
      } else {
        scrollView.scrollTo(dest.scrollTop, { disableFollow: true });
      }
      refreshLayout(scrollView);
      requestRedraw();
    };

    const cardWidthFor = (termWidth: number) => (termWidth >= 100 ? 48 : 36);

    const previewOptions: OverlayOptions = {
      nonCapturing: true,
      width: 53,
      row: 0,
      col: 0,
      maxHeight: 9,
      visible(termWidth, termHeight) {
        if (!hoveredSlot && !hoveredBottom) return false;
        const scrollView = canShowRail(termWidth, termHeight);
        if (!scrollView) {
          hoveredSlot = undefined;
          hoveredBottom = false;
          return false;
        }
        const { index } = refreshLayout(scrollView);
        const cardW = cardWidthFor(termWidth);
        const totalW = 1 + cardW + 1 + 3;

        if (hoveredBottom) {
          const bottomRow = getBottomAnchorRow(scrollView.viewportHeight);
          if (bottomRow < 0) {
            hoveredBottom = false;
            return false;
          }
          const cardHeight = Math.min(3, scrollView.viewportHeight);
          previewTopRow = Math.max(0, scrollView.viewportHeight - cardHeight);
          previewOptions.width = totalW;
          previewOptions.col = Math.max(0, termWidth - totalW);
          previewOptions.row = previewTopRow;
          previewOptions.maxHeight = cardHeight;
          return index.turnCount >= MIN_TURNS_TO_SHOW;
        }

        const latestSlot =
          lastLayout.slots.find((s) => s.itemIndex === hoveredSlot?.itemIndex) ??
          (hoveredSlot && hoveredSlot.itemIndex >= 0 && hoveredSlot.itemIndex < index.items.length
            ? {
                row: Math.max(0, Math.min(scrollView.viewportHeight - 1, hoveredSlot.row)),
                itemIndex: hoveredSlot.itemIndex,
                item: index.items[hoveredSlot.itemIndex]!,
              }
            : undefined);
        if (!latestSlot) {
          hoveredSlot = undefined;
          return false;
        }
        hoveredSlot = latestSlot;
        const item = index.items[latestSlot.itemIndex];
        const actualHeight =
          item && themeRef
            ? renderPreviewCardLines(
                item,
                index.turnCount,
                cardW,
                latestSlot.itemIndex === (undoOrigin ? Math.min(undoOrigin.itemIndex, index.items.length - 1) : -1) &&
                  latestSlot.itemIndex !== lastActiveIndex,
                themeRef,
              ).length
            : 6;
        const cardHeight = Math.min(actualHeight, scrollView.viewportHeight);
        const maxTop = Math.max(0, scrollView.viewportHeight - cardHeight);
        previewTopRow = Math.max(0, Math.min(maxTop, latestSlot.row - Math.floor(cardHeight / 2)));
        previewOptions.width = totalW;
        previewOptions.col = Math.max(0, termWidth - totalW);
        previewOptions.row = previewTopRow;
        previewOptions.maxHeight = cardHeight;
        return index.turnCount >= MIN_TURNS_TO_SHOW;
      },
    };

    const ensurePreviewOverlay = () => {
      if (previewHandle || !tuiRef || disposed) return;
      const previewComponent: Component = {
        render(width) {
          if ((!hoveredSlot && !hoveredBottom) || !tuiRef || !themeRef) return [];
          const scrollView = tuiRef.getPrimaryScrollView();
          if (!scrollView) return [];
          const { index, undoIdx } = refreshLayout(scrollView);
          const cardW = Math.max(20, width - 5);
          const bottomRow = getBottomAnchorRow(scrollView.viewportHeight);
          const streaming = hasStreamingTurn(index.items);
          if (hoveredBottom && bottomRow >= 0) {
            return renderBottomPreviewWithFisheye({
              layout: lastLayout,
              overlayTopRow: previewTopRow,
              bottomAnchorRow: bottomRow,
              cardWidth: cardW,
              activeItemIndex: lastActiveIndex,
              undoItemIndex: undoIdx,
              hasStreaming: streaming,
              theme: themeRef,
            });
          }
          if (!hoveredSlot) return [];
          const item = index.items[hoveredSlot.itemIndex];
          if (!item) return [];
          return renderPreviewWithFisheye({
            item,
            totalTurns: index.turnCount,
            hoveredSlot,
            layout: lastLayout,
            overlayTopRow: previewTopRow,
            cardWidth: cardW,
            activeItemIndex: lastActiveIndex,
            undoItemIndex: undoIdx,
            theme: themeRef,
            bottomAnchorRow: bottomRow,
            hasStreaming: streaming,
          });
        },
        handleMouse(event) {
          return handlePointerEvent(event, true);
        },
        invalidate() {
          cachedIndex = undefined;
        },
      };
      previewHandle = tuiRef.showOverlay(previewComponent, previewOptions);
    };

    const showBottomPreview = (immediate: boolean) => {
      pendingHoverSlot = undefined;
      if (hoveredBottom) {
        scheduleIdleHide();
        return;
      }
      if (hoveredSlot || immediate) {
        if (hoverOpenTimer) {
          clearTimeout(hoverOpenTimer);
          hoverOpenTimer = undefined;
        }
        hoveredSlot = undefined;
        hoveredBottom = true;
        pendingHoverBottom = false;
        ensurePreviewOverlay();
        previewHandle?.setHidden(false);
        scheduleIdleHide();
        requestRedraw();
        return;
      }
      pendingHoverBottom = true;
      if (hoverOpenTimer) clearTimeout(hoverOpenTimer);
      hoverOpenTimer = setTimeout(() => {
        hoverOpenTimer = undefined;
        if (!pendingHoverBottom || disposed) return;
        hoveredSlot = undefined;
        hoveredBottom = true;
        pendingHoverBottom = false;
        ensurePreviewOverlay();
        previewHandle?.setHidden(false);
        scheduleIdleHide();
        requestRedraw();
      }, HOVER_OPEN_DELAY_MS);
      hoverOpenTimer.unref?.();
    };

    const showPreviewForSlot = (slot: RailSlot, immediate: boolean) => {
      pendingHoverBottom = false;
      if (!hoveredBottom && hoveredSlot && hoveredSlot.itemIndex === slot.itemIndex) {
        hoveredSlot = slot;
        scheduleIdleHide();
        return;
      }
      if (hoveredSlot || hoveredBottom || immediate) {
        if (hoverOpenTimer) {
          clearTimeout(hoverOpenTimer);
          hoverOpenTimer = undefined;
        }
        hoveredBottom = false;
        hoveredSlot = slot;
        ensurePreviewOverlay();
        previewHandle?.setHidden(false);
        scheduleIdleHide();
        requestRedraw();
        return;
      }
      pendingHoverSlot = slot;
      if (hoverOpenTimer) clearTimeout(hoverOpenTimer);
      hoverOpenTimer = setTimeout(() => {
        hoverOpenTimer = undefined;
        if (!pendingHoverSlot || disposed) return;
        hoveredBottom = false;
        hoveredSlot = pendingHoverSlot;
        pendingHoverSlot = undefined;
        ensurePreviewOverlay();
        previewHandle?.setHidden(false);
        scheduleIdleHide();
        requestRedraw();
      }, HOVER_OPEN_DELAY_MS);
      hoverOpenTimer.unref?.();
    };

    const stepByDelta = (
      scrollView: ScrollViewLike,
      delta: -1 | 1,
      fallbackRow?: number,
    ): boolean => {
      const { index } = refreshLayout(scrollView);
      if (index.items.length === 0) return false;
      const now = Date.now();
      const inBurst =
        !scrollView.isFollowingEnd &&
        wheelTargetIdx !== undefined &&
        now - lastWheelAt <= WHEEL_BURST_MS &&
        (lastWheelScrollTop === undefined || scrollView.scrollTop === lastWheelScrollTop);

      let rawNext: number;
      if (scrollView.isFollowingEnd) {
        if (delta > 0) return false;
        const lastIdx = index.items.length - 1;
        const lastStart = Math.max(0, index.items[lastIdx]!.startRow - 1);
        rawNext = lastStart < scrollView.scrollTop - 1 ? lastIdx : Math.max(0, lastIdx - 1);
      } else {
        const baseIdx = inBurst
          ? Math.min(wheelTargetIdx!, index.items.length - 1)
          : findActiveItemIndex(index.items, scrollView.scrollTop, scrollView.viewportHeight);
        rawNext = baseIdx + delta;
      }

      if (rawNext >= index.items.length) {
        dismissPreview();
        scrollView.scrollToEnd();
        requestRedraw();
        return true;
      }

      const nextIdx = Math.max(0, rawNext);
      const nextSlot =
        lastLayout.slots.find((s) => s.itemIndex === nextIdx) ?? {
          row: fallbackRow ?? Math.floor(scrollView.viewportHeight / 2),
          itemIndex: nextIdx,
          item: index.items[nextIdx]!,
        };
      jumpToSlot(scrollView, nextSlot, !inBurst);
      wheelTargetIdx = nextIdx;
      lastWheelAt = now;
      lastWheelScrollTop = scrollView.scrollTop;
      const settledSlot = lastLayout.slots.find((s) => s.itemIndex === nextIdx) ?? nextSlot;
      showPreviewForSlot(settledSlot, true);
      return true;
    };

    stepActiveTurn = (delta: -1 | 1) => {
      if (disposed || !tuiRef || tuiRef.isOverlayFocused()) return;
      const scrollView = tuiRef.getPrimaryScrollView();
      if (!scrollView) return;
      if (scrollView.viewportHeight < MIN_VIEWPORT_HEIGHT) return;
      const contentH = scrollView.contentHeight ?? getFreshIndex(scrollView).totalHeight;
      if (contentH <= scrollView.viewportHeight) return;
      stepByDelta(scrollView, delta);
    };

    const handlePointerEvent = (event: TuiMouseEvent, fromPreview: boolean): TuiMouseEventResult | undefined => {
      if (disposed || !tuiRef) return undefined;
      const scrollView = tuiRef.getPrimaryScrollView();
      if (!scrollView) return undefined;
      const { index, undoIdx } = refreshLayout(scrollView);
      if (index.items.length === 0) return undefined;

      // Determine which slot the pointer refers to:
      // - On the rail or the right 3-col fisheye zone of the preview overlay, track by screenY.
      // - Over the card body itself, keep the currently previewed target stable so clicking jumps to it.
      const inCardBody = fromPreview && event.x < event.width - 3;
      const bottomRow = getBottomAnchorRow(scrollView.viewportHeight);
      const onBottomAnchor =
        bottomRow >= 0 &&
        ((fromPreview && hoveredBottom && inCardBody) || (!inCardBody && event.screenY === bottomRow));

      const targetSlot = inCardBody
        ? hoveredSlot ?? findNearestSlot(lastLayout, event.screenY)
        : findNearestSlot(lastLayout, event.screenY);
      if (!targetSlot && !onBottomAnchor) return undefined;

      if (event.type === "move") {
        if (onBottomAnchor) {
          if (inCardBody) scheduleIdleHide();
          else showBottomPreview(false);
        } else if (inCardBody) {
          scheduleIdleHide();
        } else if (targetSlot) {
          showPreviewForSlot(targetSlot, false);
        }
        return { handled: true, focus: false, render: false };
      }

      if (event.type === "wheel") {
        if (!targetSlot) return undefined;
        const delta = (event.wheelDelta ?? 0) < 0 ? -1 : 1;
        stepByDelta(scrollView, delta, targetSlot.row);
        return { handled: true, focus: false, render: true };
      }

      if (event.type === "press" && event.button === "left") {
        resetWheelBurst();
        didDrag = false;
        pressJumped = false;
        pressedBottom = onBottomAnchor;
        pressedUndo = !onBottomAnchor && Boolean(targetSlot) && targetSlot!.itemIndex === undoIdx && undoIdx !== lastActiveIndex;
        gestureOrigin = {
          scrollTop: scrollView.scrollTop,
          wasFollowingEnd: scrollView.isFollowingEnd,
          itemIndex: lastActiveIndex,
        };
        dragging = true;
        if (hoverHideTimer) {
          clearTimeout(hoverHideTimer);
          hoverHideTimer = undefined;
        }
        if (!pressedUndo && !pressedBottom && targetSlot) {
          jumpToSlot(scrollView, targetSlot, false);
          pressJumped = true;
          showPreviewForSlot(targetSlot, true);
        }
        return { handled: true, capture: true, focus: false, render: true };
      }

      if (event.type === "drag" && dragging) {
        didDrag = true;
        pressedUndo = false;
        if (pressedBottom && bottomRow >= 0 && event.screenY === bottomRow) {
          return { handled: true, capture: true, focus: false, render: false };
        }
        pressedBottom = false;
        const dragSlot = resolveDragSlot(index.items, lastLayout, event.screenY, scrollView.viewportHeight);
        if (dragSlot) {
          jumpToSlot(scrollView, dragSlot, false);
          pressJumped = true;
          showPreviewForSlot(dragSlot, true);
        }
        return { handled: true, capture: true, focus: false, render: true };
      }

      if (event.type === "release") {
        const wasDragging = dragging;
        dragging = false;
        if (wasDragging && pressJumped && gestureOrigin) {
          if (Math.abs(scrollView.scrollTop - gestureOrigin.scrollTop) > 1) {
            undoOrigin = gestureOrigin;
          }
        }
        gestureOrigin = undefined;
        scheduleIdleHide();
        return { handled: true, focus: false, render: true };
      }

      if (event.type === "click" && event.button === "left") {
        if (pressedBottom && !didDrag) {
          pressedBottom = false;
          undoOrigin = undefined;
          dismissPreview();
          scrollView.scrollToEnd();
          requestRedraw();
          return { handled: true, focus: false, render: true };
        }
        pressedBottom = false;
        if (pressedUndo && !didDrag) {
          pressedUndo = false;
          toggleUndo(scrollView);
          return { handled: true, focus: false, render: true };
        }
        pressedUndo = false;
        if (!pressJumped && targetSlot) {
          jumpToSlot(scrollView, targetSlot, true);
          showPreviewForSlot(targetSlot, true);
        }
        pressJumped = false;
        return { handled: true, focus: false, render: true };
      }

      return undefined;
    };

    const railOptions: OverlayOptions = {
      nonCapturing: true,
      width: 1,
      row: 0,
      col: 0,
      maxHeight: 24,
      visible(termWidth, termHeight) {
        const scrollView = canShowRail(termWidth, termHeight);
        if (!scrollView) {
          if (hoveredSlot || hoveredBottom) {
            hoveredSlot = undefined;
            hoveredBottom = false;
            previewHandle?.setHidden(true);
          }
          return false;
        }
        railOptions.col = Math.max(0, termWidth - 1);
        railOptions.row = 0;
        railOptions.maxHeight = scrollView.viewportHeight;
        return true;
      },
    };

    const disposeAll = () => {
      if (disposed) return;
      disposed = true;
      clearHoverTimers();
      resetWheelBurst();
      restoreMouseLeaveObserver?.();
      restoreMouseLeaveObserver = undefined;
      hasExactLeaveObserver = false;
      unsubInput?.();
      unsubInput = undefined;
      previewHandle?.hide();
      previewHandle = undefined;
      closeRail?.(undefined);
      closeRail = undefined;
      cachedIndex = undefined;
      hoveredSlot = undefined;
      pendingHoverSlot = undefined;
      hoveredBottom = false;
      pendingHoverBottom = false;
      undoOrigin = undefined;
      tuiRef = undefined;
      themeRef = undefined;
    };

    teardownCurrent = disposeAll;

    void ctx.ui
      .custom<undefined>(
        (tui, theme, _kb, done) => {
          closeRail = done;
          if (disposed || !isViewportTui(tui)) {
            done(undefined);
            return { render: () => [], invalidate() {} };
          }
          tuiRef = tui;
          themeRef = theme;
          if (typeof tui.dispatchMouseToOverlay === "function") {
            const prevDispatch = tui.dispatchMouseToOverlay;
            const proto = Object.getPrototypeOf(tui) as { dispatchMouseToOverlay?: unknown } | null;
            const protoDispatch =
              typeof proto?.dispatchMouseToOverlay === "function"
                ? (proto.dispatchMouseToOverlay as ViewportTuiLike["dispatchMouseToOverlay"])
                : undefined;
            const wrappedDispatch: NonNullable<ViewportTuiLike["dispatchMouseToOverlay"]> = function (
              this: unknown,
              event: TuiMouseEvent,
            ) {
              const res = prevDispatch.call(this, event);
              if (!disposed && !dragging && !res?.hit && (hoveredSlot || pendingHoverSlot || hoveredBottom || pendingHoverBottom)) {
                dismissPreview();
              }
              return res;
            };
            tui.dispatchMouseToOverlay = wrappedDispatch;
            hasExactLeaveObserver = true;
            restoreMouseLeaveObserver = () => {
              tui.dispatchMouseToOverlay = protoDispatch ?? prevDispatch;
            };
          }
          if (typeof tui.addInputListener === "function") {
            unsubInput = tui.addInputListener((data) => {
              const isStepUp = matchesKey(data, Key.alt("up")) || matchesKey(data, Key.alt("pageUp"));
              const isStepDown = matchesKey(data, Key.alt("down")) || matchesKey(data, Key.alt("pageDown"));
              if ((isStepUp || isStepDown) && isMainChatFocused(tui)) {
                if (!isKeyRelease(data)) {
                  stepActiveTurn?.(isStepUp ? -1 : 1);
                }
                return { consume: true };
              }
              if ((hoveredSlot || hoveredBottom) && !isMouseSequence(data)) {
                dismissPreview();
              }
              return undefined;
            });
          }

          const railComponent: Component & { dispose?: () => void } = {
            render(_width) {
              if (disposed || !tuiRef || !themeRef) return [];
              const scrollView = tuiRef.getPrimaryScrollView();
              if (!scrollView) return [];
              const { index, undoIdx } = refreshLayout(scrollView);
              return renderRailLines(
                lastLayout,
                scrollView.viewportHeight,
                lastActiveIndex,
                undoIdx,
                scrollView.scrollTop,
                themeRef,
                hasStreamingTurn(index.items),
              );
            },
            handleMouse(event) {
              return handlePointerEvent(event, false);
            },
            invalidate() {
              cachedIndex = undefined;
            },
            dispose() {
              disposeAll();
            },
          };
          return railComponent;
        },
        {
          overlay: true,
          overlayOptions: railOptions,
        },
      )
      .catch(() => {
        disposeAll();
      });
  };

  pi.on("session_start", (_event, ctx) => {
    mount(ctx);
  });

  pi.on("session_shutdown", () => {
    teardownCurrent?.();
    teardownCurrent = undefined;
    stepActiveTurn = undefined;
  });
}
