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
const { Text, visibleWidth } = await import(pathToFileURL(tuiPath).href);

const { initTheme, theme, getMarkdownTheme } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/theme/theme.js")).href
);
const {
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  SkillInvocationMessageComponent,
} = await import(pathToFileURL(path.join(hostRoot, "dist/index.js")).href);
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

const { default: piUiSystemCardsExtension, installSystemCards, uninstallSystemCards } = await jiti.import(
  path.join(here, "index.ts"),
);

const assertTranslucentCard = (rawLines, width, expectLeadingBlank = false) => {
  const startIdx = expectLeadingBlank ? 1 : 0;
  if (expectLeadingBlank) assert.equal(rawLines[0], "");
  const cardLines = rawLines.slice(startIdx);
  assert.ok(cardLines.length >= 3, `expected >= 3 card lines, got ${cardLines.length}`);
  const plain = cardLines.map(stripVTControlCharacters);
  assert.match(plain[0], /^ ╭─ .*─╮$/);
  assert.match(plain[plain.length - 1], /^ ╰─+╯$/);
  for (const line of cardLines) {
    assert.doesNotMatch(line, /\x1b\[(?:48;|4[0-7]m)/, `must not emit opaque bg: ${JSON.stringify(line)}`);
    assert.equal(visibleWidth(line), width - 1, `expected symmetric pad width ${width - 1}: ${stripVTControlCharacters(line)}`);
  }
  return plain.join("\n");
};

test("renders compaction, branch, skill, and default custom messages as translucent 1px rounded cards", (t) => {
  installSystemCards(() => theme);
  t.after(() => uninstallSystemCards());

  const mdTheme = getMarkdownTheme();

  // 1. CompactionSummaryMessageComponent: collapsed -> click -> expanded
  const compaction = new CompactionSummaryMessageComponent(
    { tokensBefore: 64200, summary: "## 阶段总结\n\n已完成模块重构与回归测试。" },
    mdTheme,
    1,
  );
  const compactCollapsed = assertTranslucentCard(compaction.render(84), 84);
  const compactLines = compactCollapsed.split("\n");
  assert.match(compactLines[0], /上下文压缩/);
  assert.match(compactLines[1], /已压缩 64,200 tokens 上下文/);
  assert.match(compactCollapsed, /展开/);

  // Clicking anywhere on card toggles expanded
  const clickRes = compaction.handleMouse({
    type: "click",
    button: "left",
    x: 4,
    y: 0,
    screenX: 4,
    screenY: 0,
    width: 84,
    height: 3,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(clickRes?.handled, true);
  assert.equal(compaction.expanded, true);
  const compactExpanded = assertTranslucentCard(compaction.render(84), 84);
  assert.match(compactExpanded, /收起/);
  assert.match(compactExpanded, /已完成模块重构与回归测试/);

  // 2. BranchSummaryMessageComponent
  const branch = new BranchSummaryMessageComponent(
    { summary: "从分支 A 切回主线，保留工具折叠修复。" },
    mdTheme,
    1,
  );
  assert.match(assertTranslucentCard(branch.render(84), 84), /分支摘要/);
  branch.setExpanded(true);
  assert.match(assertTranslucentCard(branch.render(84), 84), /保留工具折叠修复/);

  // 3. SkillInvocationMessageComponent
  const skill = new SkillInvocationMessageComponent(
    { name: "prove-it", content: "交付前必须给出可核验的证据。" },
    mdTheme,
    1,
  );
  assert.match(assertTranslucentCard(skill.render(84), 84), /技能 · prove-it/);
  skill.setExpanded(true);
  assert.match(assertTranslucentCard(skill.render(84), 84), /交付前必须给出可核验的证据/);

  // 4. CustomMessageComponent: default box gets translucent card; custom renderer passes through untouched
  const defaultCustom = new CustomMessageComponent(
    { role: "custom", customType: "sync-notice", content: "配置同步完成，共更新 2 项。" },
    undefined,
    mdTheme,
    1,
  );
  const customCard = assertTranslucentCard(defaultCustom.render(84), 84, true);
  assert.match(customCard, /◈ sync-notice/);
  assert.match(customCard, /配置同步完成/);

  const customRendered = new CustomMessageComponent(
    { role: "custom", customType: "ext-owned", content: "ignored" },
    () => new Text("CUSTOM_RENDERER_PASSTHROUGH", 0, 0),
    mdTheme,
    1,
  );
  const passthrough = customRendered.render(84).map(stripVTControlCharacters).join("\n");
  assert.match(passthrough, /CUSTOM_RENDERER_PASSTHROUGH/);
  assert.doesNotMatch(passthrough, /╭─/);

  // 5. BashExecutionComponent (`!` and `!!`): translucent rounded card, Chinese status, click-to-expand
  const fakeUi = { requestRender() {} };
  const bashComp = new BashExecutionComponent("git status", fakeUi, false, 1);
  const runningCard = assertTranslucentCard(bashComp.render(84), 84, true);
  assert.match(runningCard, /… \$ git status/);
  assert.match(runningCard, /运行中 · Esc 取消/);

  const longOut = Array.from({ length: 26 }, (_, i) => `line-${i + 1}`).join("\n");
  bashComp.appendOutput(longOut);
  bashComp.setComplete(0, false);
  const collapsedBash = assertTranslucentCard(bashComp.render(84), 84, true);
  assert.match(collapsedBash, /✓ \$ git status/);
  assert.match(collapsedBash, /已折叠前 6 行/);
  assert.doesNotMatch(collapsedBash, /line-1\b/);

  const bashClick = bashComp.handleMouse({
    type: "click",
    button: "left",
    x: 5,
    y: 1,
    screenX: 5,
    screenY: 1,
    width: 84,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(bashClick?.handled, true);
  const expandedBash = assertTranslucentCard(bashComp.render(84), 84, true);
  assert.match(expandedBash, /line-1\b/);
  assert.match(expandedBash, /收起/);

  const excludedErr = new BashExecutionComponent("false", fakeUi, true, 1);
  excludedErr.setComplete(1, false);
  const errCard = assertTranslucentCard(excludedErr.render(84), 84, true);
  assert.match(errCard, /✕ \$ false/);
  assert.match(errCard, /不入上下文/);
  assert.match(errCard, /退出码 1/);
});

test("only activates in TUI mode and cleanly restores native prototypes on session_shutdown", async () => {
  const listeners = new Map();
  piUiSystemCardsExtension({
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
  });

  const mdTheme = getMarkdownTheme();
  const sample = new SkillInvocationMessageComponent({ name: "demo", content: "body" }, mdTheme, 1);

  // Non-TUI mode leaves native renderer untouched
  for (const fn of listeners.get("session_start") ?? []) {
    await fn({}, { mode: "print", hasUI: false, ui: { theme } });
  }
  assert.doesNotMatch(sample.render(80).map(stripVTControlCharacters).join("\n"), /╭─/);

  // TUI mode activates cards
  for (const fn of listeners.get("session_start") ?? []) {
    await fn({}, { mode: "tui", hasUI: true, ui: { theme } });
  }
  assert.match(sample.render(80).map(stripVTControlCharacters).join("\n"), /╭─ ✦ 技能 · demo/);

  // Shutdown restores native rendering cleanly
  for (const fn of listeners.get("session_shutdown") ?? []) {
    await fn({}, {});
  }
  const restored = sample.render(80).map(stripVTControlCharacters).join("\n");
  assert.doesNotMatch(restored, /╭─/);
  assert.match(restored, /\[skill\] demo/);
});

test("in-process headless child session start/shutdown and stale parent shutdown do not unpatch active TUI cards", async (t) => {
  t.after(() => uninstallSystemCards());

  const makeSession = () => {
    const listeners = new Map();
    piUiSystemCardsExtension({
      on(event, fn) {
        listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      },
    });
    return async (event, ctx = {}) => {
      for (const fn of listeners.get(event) ?? []) {
        await fn({}, ctx);
      }
    };
  };

  const mdTheme = getMarkdownTheme();
  const compaction = new CompactionSummaryMessageComponent(
    { tokensBefore: 716684, summary: "已压缩阶段成果。" },
    mdTheme,
    1,
  );

  const parentEmit = makeSession();
  const childEmit = makeSession();
  const reloadedParentEmit = makeSession();

  // Parent TUI installs translucent compaction card
  await parentEmit("session_start", { mode: "tui", hasUI: true, ui: { theme } });
  assert.match(assertTranslucentCard(compaction.render(84), 84), /上下文压缩/);

  // In-process subagent (print / no UI) starts and later shuts down: parent card must stay patched
  await childEmit("session_start", { mode: "print", hasUI: false, ui: { theme } });
  assert.match(assertTranslucentCard(compaction.render(84), 84), /已压缩 716,684 tokens 上下文/);

  await childEmit("session_shutdown", { mode: "print", hasUI: false });
  assert.match(assertTranslucentCard(compaction.render(84), 84), /已压缩 716,684 tokens 上下文/);

  // Overlapping reload: new TUI session takes ownership before old TUI shuts down
  await reloadedParentEmit("session_start", { mode: "tui", hasUI: true, ui: { theme } });
  await parentEmit("session_shutdown", { mode: "tui", hasUI: true });
  assert.match(assertTranslucentCard(compaction.render(84), 84), /上下文压缩/);

  // Only the active TUI owner's shutdown restores native rendering
  await reloadedParentEmit("session_shutdown", { mode: "tui", hasUI: true });
  const restored = compaction.render(84).map(stripVTControlCharacters).join("\n");
  assert.doesNotMatch(restored, /╭─/);
  assert.match(restored, /\[compaction\]/);
});
