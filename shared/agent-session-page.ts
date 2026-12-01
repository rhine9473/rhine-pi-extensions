import type {
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  Focusable,
  TUI,
  TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  AgentTranscriptRenderer,
  type AgentTranscriptDocument,
} from "./agent-transcript.ts";
import { hintLine, type ScreenHint } from "./screen-chrome.ts";
import { spinnerFrame } from "./spinner.ts";
import { sanitizeTerminalText } from "./terminal-text.ts";
import { TranscriptViewport } from "./transcript-viewport.ts";

const SCROLL_STEP = 6;

export type AgentSessionPageStatus = "running" | "done" | "error" | "uncertain";

export interface AgentSessionPageState {
  readonly id: string;
  readonly title: string;
  readonly status: AgentSessionPageStatus;
  readonly document: AgentTranscriptDocument;
  readonly metadata?: ReadonlyArray<string | undefined>;
  readonly errorText?: string;
  readonly emptyText?: string;
}

export interface AgentSessionPageSource {
  getState(): AgentSessionPageState | undefined;
  close(): void;
  abort?(): void;
}

export interface AgentSessionPageOptions {
  /** Inherited from the parent UI when the child page opens. */
  readonly toolsExpanded?: boolean;
}

function safeLine(value: string) {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

function configuredKeys(
  keybindings: KeybindingsManager,
  binding: Parameters<KeybindingsManager["getKeys"]>[0],
) {
  return keybindings.getKeys(binding).join("/") || "unbound";
}

function stateGlyph(state: AgentSessionPageState, theme: Theme, now: number) {
  switch (state.status) {
    case "running":
      return theme.fg("warning", spinnerFrame(now));
    case "done":
      return theme.fg("success", "✓");
    case "error":
      return theme.fg("error", "✗");
    case "uncertain":
      return theme.fg("warning", "?");
  }
}

/**
 * One full-screen child-session page shared by Direct and Workflow adapters.
 * The source owns lifecycle facts; this module owns only page rendering,
 * reading position, and navigation back to the parent view.
 */
export class AgentSessionPage implements Component, Focusable {
  private tui: TUI;
  private theme: Theme;
  private keybindings: KeybindingsManager;
  private source: AgentSessionPageSource;
  private renderer = new AgentTranscriptRenderer();
  private viewport = new TranscriptViewport();
  private rowCount = 0;
  private viewportSize = 1;
  private toolsExpanded: boolean;
  private availableRows?: (width: number) => number;
  /**
   * Whether the opening anchor has been decided. A page opens on a transcript
   * that already exists, so the first render is the only moment that can tell
   * "output produced before I looked" from "output arriving while I watch".
   */
  private anchored = false;
  private mouseReporting = false;
  private disposed = false;

  private _focused = false;
  get focused() {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    // In regular mode the terminal otherwise scrolls its own history, exposing
    // the parent above a partially visible child page. Fullscreen Pi already
    // owns mouse reporting and dispatches normalized events to handleMouse.
    const capture = value && !this.disposed && this.tui.mode === "regular";
    if (capture !== this.mouseReporting) {
      this.mouseReporting = capture;
      this.tui.terminal.write(
        capture ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1000l\x1b[?1006l",
      );
    }
  }

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    source: AgentSessionPageSource,
    options?: AgentSessionPageOptions,
    /** Native editor mounts may reserve rows for the host footer and widgets. */
    availableRows?: (width: number) => number,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.source = source;
    this.toolsExpanded = options?.toolsExpanded === true;
    this.availableRows = availableRows;
  }

  handleInput(data: string) {
    const mouse = /^\x1b\[<(\d+);\d+;\d+([Mm])$/.exec(data);
    if (mouse) {
      const button = Number(mouse[1]);
      if (mouse[2] === "M" && (button & 64) !== 0 && (button & 3) < 2) {
        this.scroll((button & 1) === 0 ? -SCROLL_STEP : SCROLL_STEP);
      }
      return;
    }
    const state = this.source.getState();
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.toolsExpanded = !this.toolsExpanded;
      this.tui.requestRender();
      return;
    }
    if (
      this.source.abort &&
      state?.status === "running" &&
      this.keybindings.matches(data, "app.clear")
    ) {
      this.source.abort();
      return;
    }
    if (
      this.keybindings.matches(data, "app.interrupt") ||
      this.keybindings.matches(data, "tui.select.cancel")
    ) {
      this.source.close();
      return;
    }

    if (
      this.keybindings.matches(data, "tui.editor.cursorLeft") ||
      data === "h"
    ) {
      this.source.close();
      return;
    }
    if (this.keybindings.matches(data, "tui.editor.cursorUp") || data === "k") {
      this.viewport.scrollBy(-SCROLL_STEP, this.rowCount, this.viewportSize);
      this.tui.requestRender();
      return;
    }
    if (
      this.keybindings.matches(data, "tui.editor.cursorDown") ||
      data === "j"
    ) {
      this.viewport.scrollBy(SCROLL_STEP, this.rowCount, this.viewportSize);
      this.tui.requestRender();
      return;
    }
    if (
      this.keybindings.matches(data, "tui.editor.pageUp") ||
      matchesKey(data, Key.ctrl("u"))
    ) {
      this.viewport.scrollBy(
        -this.viewportSize,
        this.rowCount,
        this.viewportSize,
      );
      this.tui.requestRender();
      return;
    }
    if (
      this.keybindings.matches(data, "tui.editor.pageDown") ||
      matchesKey(data, Key.ctrl("d"))
    ) {
      this.viewport.scrollBy(
        this.viewportSize,
        this.rowCount,
        this.viewportSize,
      );
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.home) || data === "g") {
      this.viewport.scrollToTop(this.rowCount, this.viewportSize);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.end) || data === "G") {
      this.viewport.scrollToEnd(this.rowCount, this.viewportSize);
      this.tui.requestRender();
      return;
    }
  }

  private scroll(delta: number) {
    this.viewport.scrollBy(delta, this.rowCount, this.viewportSize);
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "wheel") return;
    this.scroll(event.wheelDelta ?? 0);
    return { handled: true };
  }

  dispose() {
    this.disposed = true;
    this.focused = false;
  }

  private rule(width: number, left = "", right = "") {
    const available = Math.max(1, width);
    const bar = (n: number) => this.theme.fg("borderMuted", "─".repeat(Math.max(0, n)));
    const leftWidth = visibleWidth(left);
    const paddedRight = right ? ` ${right} ${bar(1)}` : "";
    const rightWidth = visibleWidth(paddedRight);
    if (!paddedRight || leftWidth + rightWidth + 2 > available) {
      return truncateToWidth(
        left + bar(Math.max(0, available - leftWidth)),
        available,
      );
    }
    return left + bar(Math.max(1, available - leftWidth - rightWidth)) + paddedRight;
  }

  render(width: number) {
    const state = this.source.getState();
    const height = Math.max(
      1,
      this.availableRows?.(width) ?? (this.tui.terminal.rows || 30),
    );
    if (height < 4) {
      // A native editor can temporarily leave only one row after its widgets.
      // Keep the exit binding visible without changing the transcript anchor;
      // normal rendering will resume when the host gives us enough space.
      const summary = state
        ? `${state.status} · ${safeLine(state.title) || safeLine(state.id)}`
        : "该子会话已结束";
      return [
        this.theme.fg(
          "dim",
          `${configuredKeys(this.keybindings, "app.interrupt")} 返回 · ${summary}`,
        ),
        this.theme.fg("dim", "请拉宽终端窗口以查看内容"),
        state?.errorText
          ? this.theme.fg("error", safeLine(state.errorText))
          : "",
      ]
        .slice(0, height)
        .map((line) => truncateToWidth(line, Math.max(1, width)));
    }
    if (!state) {
      const border = this.theme.fg(
        "borderMuted",
        "─".repeat(Math.max(1, width)),
      );
      const lines = [
        border,
        this.theme.fg("dim", "该子会话已结束"),
      ];
      while (lines.length < height - 1) lines.push("");
      lines.push(border);
      return lines;
    }

    const now = Date.now();
    const title = safeLine(state.title) || state.id;
    const headerLeft =
      this.theme.fg("borderMuted", "─ ") +
      stateGlyph(state, this.theme, now) +
      " " +
      this.theme.fg("accent", this.theme.bold(title)) +
      " ";
    const metadata = (state.metadata ?? [])
      .map((item) => (item ? safeLine(item) : ""))
      .filter(Boolean)
      .map((item) => this.theme.fg("muted", item));
    const dot = this.theme.fg("dim", " · ");
    while (
      metadata.length > 1 &&
      visibleWidth(headerLeft) + visibleWidth(metadata.join(dot)) + 4 > width
    ) {
      metadata.shift();
    }

    const topGap = height >= 6 ? 1 : 0;
    const chromeRows = 4 + topGap;
    const errorRows = state.errorText ? 1 : 0;
    const bodyHeight = Math.max(1, height - chromeRows);
    const transcriptCapacity = Math.max(1, bodyHeight - errorRows);
    const transcript = this.renderer.render(state.document, width, this.theme, {
      now,
      expanded: this.toolsExpanded,
    });
    this.rowCount = transcript.length;
    this.viewportSize = transcriptCapacity;
    // Running children open at their latest output and keep following. Settled,
    // failed, and uncertain history opens at the beginning so the question and
    // first answer remain readable. Decide once: settlement must not move a
    // reader who is already following or has deliberately paused.
    if (!this.anchored) {
      this.anchored = true;
      if (
        state.status !== "running" &&
        transcript.length > transcriptCapacity
      ) {
        this.viewport.scrollToTop(transcript.length, transcriptCapacity);
      }
    }
    this.viewport.reconcile(transcript.length, transcriptCapacity);

    const lines = [
      this.rule(
        width,
        truncateToWidth(
          headerLeft,
          Math.max(1, width - visibleWidth(metadata.join(dot)) - 4),
        ),
        metadata.join(dot),
      ),
    ];
    if (topGap > 0) lines.push("");
    const body: string[] = [];
    if (state.errorText) {
      body.push(
        truncateToWidth(
          this.theme.fg("error", `错误: ${safeLine(state.errorText)}`),
          width,
        ),
      );
    }
    const visible = transcript.slice(
      this.viewport.scrollTop,
      this.viewport.scrollTop + transcriptCapacity,
    );
    if (visible.length === 0) {
      body.push(this.theme.fg("dim", state.emptyText ?? "等待输出…"));
    } else {
      body.push(...visible);
    }
    while (body.length < bodyHeight) body.push("");
    lines.push(...body.slice(0, bodyHeight));

    const linesAbove = this.viewport.linesAbove(
      transcript.length,
      transcriptCapacity,
    );
    const linesBelow = this.viewport.linesBelow(
      transcript.length,
      transcriptCapacity,
    );
    // Both directions are reported so hidden output is discoverable whether
    // the reader is at the opening, following new output, or paused between.
    const overflowNote = [
      state.status === "running"
        ? this.viewport.followingEnd
          ? "自动跟随"
          : "已暂停 · End/G 回到底部"
        : "",
      linesAbove > 0 ? `↑ ${linesAbove}` : "",
      linesBelow > 0 ? `↓ ${linesBelow}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(
      this.rule(
        width,
        this.theme.fg("borderMuted", "─"),
        overflowNote ? this.theme.fg("dim", overflowNote) : "",
      ),
    );
    const keys = (binding: Parameters<KeybindingsManager["getKeys"]>[0]) =>
      configuredKeys(this.keybindings, binding);
    const hints: ScreenHint[] = [];
    hints.push([keys("app.interrupt"), "返回"]);
    if (this.source.abort) hints.push([keys("app.clear"), "中止运行"]);
    hints.push([
      keys("app.tools.expand"),
      this.toolsExpanded ? "折叠工具" : "展开工具",
    ]);
    hints.push(
      [
        `${keys("tui.editor.cursorUp")}/${keys("tui.editor.cursorDown")}`,
        "滚动",
      ],
      [`${keys("tui.editor.pageUp")}/${keys("tui.editor.pageDown")}`, "翻页"],
      ["g/G", "顶部/底部"],
    );
    lines.push(hintLine(this.theme, hints, width));
    lines.push(this.rule(width, this.theme.fg("borderMuted", "─")));
    return lines.slice(0, height);
  }

  invalidate() {
    this.renderer.invalidate();
  }
}
