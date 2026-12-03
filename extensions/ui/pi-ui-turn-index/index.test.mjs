import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

const hostRoot =
  process.env.PI_TEST_HOST ||
  (process.env.APPDATA
    ? path.join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent")
    : path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent"));
const hostRequire = createRequire(path.join(hostRoot, "package.json"));
const tuiPath = hostRequire.resolve("@earendil-works/pi-tui");
const { Container, ScrollView, Spacer, Text, visibleWidth } = await import(pathToFileURL(tuiPath).href);

const { initTheme, theme, getMarkdownTheme } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/theme/theme.js")).href
);
const { UserMessageComponent } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/components/user-message.js")).href
);
const { AssistantMessageComponent } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/components/assistant-message.js")).href
);
const { CompactionSummaryMessageComponent } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/components/compaction-summary-message.js")).href
);
const { CustomEntryComponent } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/components/custom-entry.js")).href
);
const { createInteractiveTuiReference } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/tui-renderer.js")).href
);
initTheme();

const { createJiti } = await import(
  pathToFileURL(path.join(hostRoot, "dist/core/extensions/jiti-loader.js")).href
);
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    "@earendil-works/pi-tui": tuiPath,
    "@earendil-works/pi-coding-agent": path.join(hostRoot, "dist/index.js"),
  },
});

const {
  default: piUiTurnIndexExtension,
  extractIndexFromScrollView,
  findActiveItemIndex,
  getBottomAnchorRow,
  layoutRailSlots,
  renderBottomPreviewWithFisheye,
  renderPreviewWithFisheye,
  renderRailLines,
  resolveDragSlot,
} = await jiti.import(path.join(here, "index.ts"));

function makeAssistantMsg({ text, tools = [], stopReason = "stop", timestamp = 0 }) {
  const content = [];
  for (const name of tools) {
    content.push({ type: "toolCall", id: `tc-${name}`, name, arguments: {} });
  }
  if (text) {
    content.push({ type: "text", text });
  }
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp,
  };
}

function buildRealChatScrollView(width = 100, viewportHeight = 16) {
  const mdTheme = getMarkdownTheme();
  const doc = new Container();
  const header = new Container();
  header.addChild(new Text("Pi Header Banner\nSecond header line", 1, 0));
  const chat = new Container();

  const t0 = new Date(2026, 11, 1, 14, 30, 0).getTime();

  // Compaction summary at top of chat
  chat.addChild(
    new CompactionSummaryMessageComponent(
      { tokensBefore: 64200, summary: "已压缩早期讨论：确定了架构边界与测试方案。" },
      mdTheme,
      1,
    ),
  );
  chat.addChild(new Spacer(1));

  // Turn 1: normal Q&A
  chat.addChild(new UserMessageComponent("vite相当于CMake或者makefile是吧", mdTheme, 1, [], "u1", t0));
  chat.addChild(
    new AssistantMessageComponent(
      makeAssistantMsg({
        text: "方向对，但 Vite 比 Makefile 多包了两层东西。它相当于 Makefile + gcc/ld + 一个带热更新的仿真器。",
        timestamp: t0 + 133_000,
      }),
      false,
      mdTheme,
    ),
  );
  chat.addChild(new Spacer(2));

  // Turn 2: tool-only assistant turn + standalone `!` command output + turn-time divider
  chat.addChild(new UserMessageComponent("帮我跑下测试看看", mdTheme, 1, [], "u2", t0 + 200_000));
  chat.addChild(
    new AssistantMessageComponent(
      makeAssistantMsg({ tools: ["read", "bash"], timestamp: t0 + 205_000 }),
      false,
      mdTheme,
    ),
  );
  chat.addChild(new Text("$ git status\nclean\nline3\nline4", 1, 0));
  chat.addChild(
    new CustomEntryComponent(
      { type: "custom", id: "tt-2", parentId: "u2", timestamp: new Date(t0 + 271_000).toISOString(), customType: "turn-time", data: { ms: 71_000, outcome: "completed" } },
      () => new Text("── ✓ 耗时 1m11s ──", 0, 0),
      1,
    ),
  );
  chat.addChild(new Spacer(2));

  // Turn 3: error turn
  chat.addChild(new UserMessageComponent("为什么这次请求报错了", mdTheme, 1, [], "u3", t0 + 300_000));
  chat.addChild(
    new AssistantMessageComponent(
      makeAssistantMsg({ text: "上游超时，请求已中止。", stopReason: "error", timestamp: t0 + 312_000 }),
      false,
      mdTheme,
    ),
  );
  chat.addChild(new Spacer(2));

  // Turn 4: multi-line CJK prompt + longer reply so total content exceeds viewportHeight
  chat.addChild(new UserMessageComponent("把对话索引做成右侧极简刻度条", mdTheme, 1, [], "u4", t0 + 400_000));
  chat.addChild(
    new AssistantMessageComponent(
      makeAssistantMsg({
        text: "好的，采用非抢占 1 列右侧刻度条，往上翻历史时自动出现。\n\n第二段补充细节。\n第三行。\n第四行。",
        timestamp: t0 + 415_000,
      }),
      false,
      mdTheme,
    ),
  );

  doc.addChild(header);
  doc.addChild(chat);

  const scrollView = new ScrollView(doc, { follow: "end", primary: true });
  const allLines = scrollView.render(width);
  scrollView.updateLayout(allLines.length, viewportHeight, () => {});
  return { scrollView, allLines, chat };
}

test("extracts exact screen row offsets from real Pi ScrollView component tree (compaction, tools, errors)", () => {
  const { scrollView, allLines } = buildRealChatScrollView(100, 16);
  const extracted = extractIndexFromScrollView(scrollView);

  assert.equal(extracted.turnCount, 4);
  assert.equal(extracted.items.length, 5, "1 compaction + 4 turns");
  assert.equal(extracted.items[0].kind, "compaction");
  assert.equal(extracted.items[0].tokensBefore, 64200);

  // Verify every turn's startRow matches its actual rendered text in ScrollView lines!
  for (const item of extracted.items) {
    if (item.kind !== "turn") continue;
    const slice = allLines
      .slice(item.startRow, Math.min(allLines.length, item.startRow + 5))
      .map(stripVTControlCharacters)
      .join(" ");
    assert.ok(
      slice.includes(item.promptText.slice(0, 6)),
      `turn #${item.turnNumber} startRow=${item.startRow} did not align with rendered text: ${JSON.stringify(slice)}`,
    );
  }

  const turn1 = extracted.items[1];
  assert.equal(turn1.kind, "turn");
  assert.equal(turn1.durationMs, 133_000);
  assert.match(turn1.replySummary, /Vite 比 Makefile/);

  const turn2 = extracted.items[2];
  assert.equal(turn2.kind, "turn");
  assert.equal(turn2.toolCount, 2);
  assert.equal(turn2.durationMs, 71_000, "prefers turn-time CustomEntryComponent duration over timestamp diff");
  assert.match(turn2.replySummary, /2 次工具调用：read, bash/);

  const turn3 = extracted.items[3];
  assert.equal(turn3.kind, "turn");
  assert.equal(turn3.isError, true);
});

test("layouts sparse, dense, and bucketed rails and renders translucent CJK preview cards with fisheye", () => {
  const { scrollView } = buildRealChatScrollView(100, 20);
  const { items, turnCount } = extractIndexFromScrollView(scrollView);

  // Sparse (5 items in 20 rows -> spaced every 2 rows, centered)
  const sparse = layoutRailSlots(items, 20, 1, 3);
  assert.equal(sparse.slots.length, 5);
  assert.equal(sparse.slots[1].row - sparse.slots[0].row, 2);

  // Bucketed (50 items in 12 rows -> compressed to 10 usable rows while preserving active & undo)
  const manyItems = Array.from({ length: 50 }, (_, i) => ({
    kind: "turn",
    turnNumber: i + 1,
    startRow: i * 10,
    endRow: (i + 1) * 10,
    promptText: `第 ${i + 1} 轮提问`,
    replySummary: `第 ${i + 1} 轮回答`,
    isError: false,
    isStreaming: false,
    toolCount: 0,
  }));
  const bucketed = layoutRailSlots(manyItems, 12, 23, 41);
  assert.equal(bucketed.slots.length, 10);
  assert.ok(bucketed.slots.some((s) => s.itemIndex === 23), "active turn preserved in bucketed rail");
  assert.ok(bucketed.slots.some((s) => s.itemIndex === 41), "undo turn preserved in bucketed rail");
  // Bucketed drag maps Y proportionally across all 50 turns, reaching non-bucket representatives too
  assert.equal(resolveDragSlot(manyItems, bucketed, 1, 12)?.itemIndex, 0);
  assert.equal(resolveDragSlot(manyItems, bucketed, 10, 12)?.itemIndex, 49);
  const midDrag = resolveDragSlot(manyItems, bucketed, 5, 12);
  assert.ok(midDrag && midDrag.itemIndex > 15 && midDrag.itemIndex < 30);

  // Render rail lines (every line must be width 1 and zero opaque bg)
  const railLines = renderRailLines(sparse, 20, 1, 3, 0, theme);
  assert.equal(railLines.length, 20);
  for (const line of railLines) {
    assert.equal(visibleWidth(line), 1);
    assert.doesNotMatch(line, /\x1b\[(?:48;|4[0-7]m)/);
  }
  assert.equal(stripVTControlCharacters(railLines[sparse.slots[0].row]), "┄");
  assert.equal(stripVTControlCharacters(railLines[sparse.slots[1].row]), "━");
  assert.equal(stripVTControlCharacters(railLines[sparse.slots[3].row]), "◂");
  assert.equal(getBottomAnchorRow(20), 19);
  assert.equal(getBottomAnchorRow(9), -1);
  assert.equal(stripVTControlCharacters(railLines[19]), "▾");
  const streamingRail = renderRailLines(sparse, 20, 1, 3, 0, theme, true);
  assert.equal(stripVTControlCharacters(streamingRail[19]), "▾");
  assert.notEqual(streamingRail[19], railLines[19], "streaming highlights bottom ▾ in accent vs dim");

  // Preview card for turn with tools displays both toolCount and aligned turn-time duration
  const turn2Preview = renderPreviewWithFisheye({
    item: sparse.slots[2].item,
    totalTurns: turnCount,
    hoveredSlot: sparse.slots[2],
    layout: sparse,
    overlayTopRow: Math.max(0, sparse.slots[2].row - 2),
    cardWidth: 48,
    activeItemIndex: 4,
    undoItemIndex: 3,
    theme,
    bottomAnchorRow: 19,
  })
    .map(stripVTControlCharacters)
    .join("\n");
  assert.match(turn2Preview, /2 工具 · 1m11s/);

  // Bottom ▾ preview card renders cleanly with ━━▾ accent glyph
  const bottomCard = renderBottomPreviewWithFisheye({
    layout: sparse,
    overlayTopRow: 17,
    bottomAnchorRow: 19,
    cardWidth: 48,
    activeItemIndex: 4,
    undoItemIndex: 3,
    hasStreaming: true,
    theme,
  });
  assert.equal(bottomCard.length, 3);
  for (const line of bottomCard) {
    assert.doesNotMatch(line, /\x1b\[(?:48;|4[0-7]m)/);
    assert.equal(visibleWidth(line), 1 + 48 + 1 + 3);
  }
  assert.match(bottomCard.map(stripVTControlCharacters).join("\n"), /▾ 正在生成回复[\s\S]*━━▾/);

  // Render translucent preview card + 3-col fisheye wave
  const hovered = sparse.slots[1];
  const cardWidth = 48;
  const totalWidth = 1 + cardWidth + 1 + 3;
  const topRow = Math.max(0, hovered.row - 2);
  const previewLines = renderPreviewWithFisheye({
    item: hovered.item,
    totalTurns: turnCount,
    hoveredSlot: hovered,
    layout: sparse,
    overlayTopRow: topRow,
    cardWidth,
    activeItemIndex: 4,
    undoItemIndex: 3,
    theme,
  });
  assert.ok(previewLines.length >= 5);
  for (const line of previewLines) {
    assert.doesNotMatch(line, /\x1b\[(?:48;|4[0-7]m)/, `must not paint opaque bg: ${JSON.stringify(line)}`);
    assert.equal(visibleWidth(line), totalWidth, `every preview row must align cleanly to ${totalWidth}`);
  }
  const plain = previewLines.map(stripVTControlCharacters).join("\n");
  assert.match(plain, /#1\/4 · 14:30/);
  assert.match(plain, /2m13s/);
  assert.match(plain, /vite相当于CMake或者makefile是吧/);
  assert.match(plain, /━━━/);
});

test("mounts on fullscreen TUI only, shows when scrolled up, supports click/drag/wheel/undo/key-dismiss without stealing focus", async () => {
  const { scrollView, allLines } = buildRealChatScrollView(100, 16);
  const overlays = [];
  const inputListeners = [];
  let overlayFocused = false;
  let focusedComponent = { getText: () => "" };

  const rawTui = {
    getPrimaryScrollView: () => scrollView,
    isOverlayFocused: () => overlayFocused,
    getFocusedComponent: () => focusedComponent,
    requestRender() {},
    requestViewRender() {},
    dispatchMouseToOverlay(event) {
      if (event.screenX >= 99) {
        return { hit: true, result: overlays[0]?.component.handleMouse(event) };
      }
      const preview = overlays[1];
      if (preview && !preview.hidden && event.screenX >= preview.options.col) {
        return { hit: true, result: preview.component.handleMouse(event) };
      }
      return { hit: false };
    },
    addInputListener(fn) {
      inputListeners.push(fn);
      return () => {
        const idx = inputListeners.indexOf(fn);
        if (idx >= 0) inputListeners.splice(idx, 1);
      };
    },
    showOverlay(component, options) {
      const entry = { component, options, hidden: false };
      overlays.push(entry);
      return {
        hide() {
          const i = overlays.indexOf(entry);
          if (i >= 0) overlays.splice(i, 1);
        },
        setHidden(v) {
          entry.hidden = v;
        },
        isHidden: () => entry.hidden,
        focus() {},
        unfocus() {},
        isFocused: () => false,
        getBounds: () => undefined,
      };
    },
  };
  const origDispatch = rawTui.dispatchMouseToOverlay;
  const fakeTui = createInteractiveTuiReference(() => rawTui);

  const listeners = new Map();
  const shortcuts = new Map();
  piUiTurnIndexExtension({
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    registerShortcut(key, opts) {
      shortcuts.set(key, opts.handler);
    },
  });

  const fakeCtx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom(factory, opts) {
        return new Promise((resolve) => {
          let handle;
          const comp = factory(fakeTui, theme, {}, (val) => {
            handle?.hide();
            resolve(val);
          });
          handle = fakeTui.showOverlay(comp, opts.overlayOptions);
        });
      },
    },
  };

  for (const fn of listeners.get("session_start") ?? []) await fn({}, fakeCtx);
  assert.equal(overlays.length, 1, "only 1-col rail overlay mounted initially");
  const rail = overlays[0];
  assert.equal(rail.options.nonCapturing, true);
  assert.equal(rail.options.width, 1);

  // At bottom (isFollowingEnd === true): rail MUST stay hidden so native scrollbar/selection stay untouched
  assert.equal(scrollView.isFollowingEnd, true);
  assert.equal(rail.options.visible(100, 24), false);

  // Scroll up into history -> rail becomes visible at col = 99
  scrollView.scrollTo(Math.max(0, scrollView.contentHeight - scrollView.viewportHeight - 4), {
    disableFollow: true,
  });
  assert.equal(scrollView.isFollowingEnd, false);
  assert.equal(rail.options.visible(100, 24), true);
  assert.equal(rail.options.col, 99);

  // Narrow terminal (< 80) or another focused overlay -> rail auto-hides cleanly
  assert.equal(rail.options.visible(72, 24), false);
  overlayFocused = true;
  assert.equal(rail.options.visible(100, 24), false);
  overlayFocused = false;
  assert.equal(rail.options.visible(100, 24), true);

  // Render rail to populate slots
  const railRendered = rail.component.render(1);
  assert.equal(railRendered.length, 16);

  const extracted = extractIndexFromScrollView(scrollView);
  const startScrollTop = scrollView.scrollTop;
  const activeBefore = findActiveItemIndex(extracted.items, startScrollTop, scrollView.viewportHeight);
  const layout = layoutRailSlots(extracted.items, scrollView.viewportHeight, activeBefore, -1);
  const turn1Slot = layout.slots[1];
  const originSlot = layout.slots.find((s) => s.itemIndex === activeBefore);

  // Left-click turn #1 -> jumps immediately to turn #1 without stealing focus, opens preview overlay
  const pressRes = rail.component.handleMouse({
    type: "press",
    button: "left",
    x: 0,
    y: turn1Slot.row,
    screenX: 99,
    screenY: turn1Slot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(pressRes?.handled, true);
  assert.equal(pressRes?.focus, false);
  assert.equal(scrollView.scrollTop, Math.max(0, extracted.items[1].startRow - 1));

  rail.component.handleMouse({
    type: "release",
    button: "left",
    x: 0,
    y: turn1Slot.row,
    screenX: 99,
    screenY: turn1Slot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(overlays.length, 2, "preview overlay created lazily on interaction");
  assert.equal(overlays[1].options.visible(100, 24), true);
  assert.ok(overlays[1].component.render(overlays[1].options.width).length >= 5);

  // Any non-mouse keyboard input dismisses preview card immediately without consuming key
  assert.equal(inputListeners.length, 1);
  assert.equal(inputListeners[0]("a"), undefined);
  assert.equal(overlays[1].hidden, true);

  // Hovering keeps preview open indefinitely while mouse stays on rail/card, and hides immediately on mouse leave!
  rawTui.dispatchMouseToOverlay({
    type: "move",
    button: "none",
    x: 0,
    y: turn1Slot.row,
    screenX: 99,
    screenY: turn1Slot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(overlays[1].hidden, false, "preview opens after hover debounce");
  await new Promise((r) => setTimeout(r, 750));
  assert.equal(overlays[1].hidden, false, "preview MUST stay open while mouse remains stationary on rail");
  // Move pointer off rail + card -> hides immediately
  rawTui.dispatchMouseToOverlay({
    type: "move",
    button: "none",
    x: 10,
    y: turn1Slot.row,
    screenX: 10,
    screenY: turn1Slot.row,
    width: 100,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(overlays[1].hidden, true, "preview hides immediately once mouse leaves rail + card");

  // Clicking the undo origin slot (`◂`) restores previous scrollTop!
  rail.component.render(1);
  rail.component.handleMouse({
    type: "press",
    button: "left",
    x: 0,
    y: originSlot.row,
    screenX: 99,
    screenY: originSlot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  rail.component.handleMouse({
    type: "release",
    button: "left",
    x: 0,
    y: originSlot.row,
    screenX: 99,
    screenY: originSlot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  rail.component.handleMouse({
    type: "click",
    button: "left",
    x: 0,
    y: originSlot.row,
    screenX: 99,
    screenY: originSlot.row,
    width: 1,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(scrollView.scrollTop, startScrollTop, "clicking undo tick restores exact previous scrollTop");

  // Multi-tick wheel burst upward preserves original undoOrigin instead of overwriting on every tick!
  const beforeWheelScrollTop = scrollView.scrollTop;
  const beforeWheelActive = findActiveItemIndex(extracted.items, beforeWheelScrollTop, scrollView.viewportHeight);
  const wheelUp = () =>
    rail.component.handleMouse({
      type: "wheel",
      button: "none",
      x: 0,
      y: 4,
      screenX: 99,
      screenY: 4,
      width: 1,
      height: 16,
      wheelDelta: -1,
      shift: false,
      alt: false,
      ctrl: false,
    });
  const w1 = wheelUp();
  const afterOneWheelTop = scrollView.scrollTop;
  const w2 = wheelUp();
  assert.equal(w1?.handled, true);
  assert.equal(w2?.handled, true);
  assert.ok(scrollView.scrollTop < afterOneWheelTop, "second wheel tick steps further up");

  // Clicking undo (`◂`) returns to pre-burst scrollTop, not the intermediate tick!
  const layoutAfterBurst = layoutRailSlots(
    extracted.items,
    scrollView.viewportHeight,
    findActiveItemIndex(extracted.items, scrollView.scrollTop, scrollView.viewportHeight),
    beforeWheelActive,
  );
  const burstOriginSlot = layoutAfterBurst.slots.find((s) => s.itemIndex === beforeWheelActive);
  assert.ok(burstOriginSlot);
  for (const type of ["press", "release", "click"]) {
    rail.component.handleMouse({
      type,
      button: "left",
      x: 0,
      y: burstOriginSlot.row,
      screenX: 99,
      screenY: burstOriginSlot.row,
      width: 1,
      height: 16,
      shift: false,
      alt: false,
      ctrl: false,
    });
  }
  assert.equal(scrollView.scrollTop, beforeWheelScrollTop, "wheel burst preserves original pre-burst undo origin");

  // Wheeling down near the bottom never gets stuck on clamped scrollTop and reaches scrollToEnd()
  const maxScrollTop = Math.max(0, allLines.length - scrollView.viewportHeight);
  scrollView.scrollTo(maxScrollTop, { disableFollow: true });
  assert.equal(scrollView.isFollowingEnd, false);
  for (let i = 0; i < 4 && !scrollView.isFollowingEnd; i++) {
    rail.component.handleMouse({
      type: "wheel",
      button: "none",
      x: 0,
      y: 4,
      screenX: 99,
      screenY: 4,
      width: 1,
      height: 16,
      wheelDelta: 1,
      shift: false,
      alt: false,
      ctrl: false,
    });
  }
  assert.equal(scrollView.isFollowingEnd, true, "wheeling down past last turn exits clamp and re-enters follow mode");

  // Clicking the bottom ▾ anchor jumps straight to bottom (scrollToEnd)
  scrollView.scrollTo(0, { disableFollow: true });
  assert.equal(scrollView.isFollowingEnd, false);
  const bottomRow = getBottomAnchorRow(scrollView.viewportHeight);
  assert.equal(bottomRow, 15);
  for (const type of ["press", "release", "click"]) {
    rail.component.handleMouse({
      type,
      button: "left",
      x: 0,
      y: bottomRow,
      screenX: 99,
      screenY: bottomRow,
      width: 1,
      height: 16,
      shift: false,
      alt: false,
      ctrl: false,
    });
  }
  assert.equal(scrollView.isFollowingEnd, true, "clicking bottom ▾ jumps straight to latest output");

  // Alt+Up from bottom (follow mode) jumps up to previous turn and shows preview via addInputListener (no shortcut conflict)
  const sendKey = (seq) => {
    let res;
    for (const l of inputListeners) res = l(seq) ?? res;
    return res;
  };
  assert.equal(shortcuts.size, 0, "does not register conflicting global shortcuts");
  assert.deepEqual(sendKey("\x1b[1;3A"), { consume: true });
  assert.equal(scrollView.isFollowingEnd, false, "Alt+Up exits follow mode to previous turn");
  assert.equal(overlays[1]?.hidden, false, "Alt+Up shows turn preview card");
  const topAfterOneUp = scrollView.scrollTop;
  // Kitty key-release for Alt+Up must be consumed without double-stepping or dismissing preview
  assert.deepEqual(sendKey("\x1b[1;3:3A"), { consume: true });
  assert.equal(scrollView.scrollTop, topAfterOneUp);
  assert.equal(overlays[1]?.hidden, false);

  // When a built-in selector like /scoped-models (no getText) is focused, Alt+Up passes through untouched
  const savedFocus = focusedComponent;
  focusedComponent = { getSearchInput: () => ({}) };
  assert.equal(sendKey("\x1b[1;3A"), undefined);
  focusedComponent = savedFocus;

  // Stepping down with Alt+Down returns to follow mode
  for (let i = 0; i < 4 && !scrollView.isFollowingEnd; i++) {
    sendKey("\x1b[1;3B");
  }
  assert.equal(scrollView.isFollowingEnd, true, "Alt+Down steps back to bottom follow mode");

  // Shutdown cleans up all overlays, listeners, and restores dispatchMouseToOverlay on real Proxy target
  for (const fn of listeners.get("session_shutdown") ?? []) await fn({}, fakeCtx);
  assert.equal(overlays.length, 0);
  assert.equal(inputListeners.length, 0);
  assert.notEqual(rawTui.dispatchMouseToOverlay, undefined);
  assert.equal(rawTui.dispatchMouseToOverlay({ type: "move", screenX: 10, screenY: 0 }).hit, false);
  assert.equal(typeof origDispatch, "function");

  // Regular (non-viewport) TUI cleanly exits without keeping overlays mounted
  const regularOverlays = [];
  const regularTui = {
    requestRender() {},
    showOverlay(c, o) {
      const e = { c, o };
      regularOverlays.push(e);
      return {
        hide() {
          const i = regularOverlays.indexOf(e);
          if (i >= 0) regularOverlays.splice(i, 1);
        },
        setHidden() {},
        isHidden: () => false,
        focus() {},
        unfocus() {},
        isFocused: () => false,
        getBounds: () => undefined,
      };
    },
  };
  const regularCtx = {
    mode: "tui",
    hasUI: true,
    ui: {
      custom(factory, opts) {
        return new Promise((resolve) => {
          let handle;
          let closed = false;
          const comp = factory(regularTui, theme, {}, (val) => {
            closed = true;
            handle?.hide();
            resolve(val);
          });
          if (!closed) handle = regularTui.showOverlay(comp, opts.overlayOptions);
        });
      },
    },
  };
  for (const fn of listeners.get("session_start") ?? []) await fn({}, regularCtx);
  assert.equal(regularOverlays.length, 0, "regular mode must not mount any overlay");
});
