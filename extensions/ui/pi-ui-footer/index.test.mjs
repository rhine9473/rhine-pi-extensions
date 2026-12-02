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
const { visibleWidth } = await import(pathToFileURL(tuiPath).href);

const { initTheme, theme } = await import(
  pathToFileURL(path.join(hostRoot, "dist/modes/interactive/theme/theme.js")).href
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
  default: piUiFooterExtension,
  collectSessionUsageTotals,
  formatCost,
  formatModelLabel,
  formatTokens,
  getSupportedThinkingLevels,
  nextThinkingLevel,
  renderContextBar,
  renderFooterLines,
  renderFooterWithHitZones,
} = await jiti.import(path.join(here, "index.ts"));

test("formats model names, cost boundaries, hairline context bars, and sheds gracefully across widths", () => {
  assert.equal(formatModelLabel({ id: "google-vertex/gemini-4-neon", name: "Gemini 4 Neon · Antigravity (local agy CLI)" }), "Gemini 4 Neon");
  assert.equal(formatModelLabel({ id: "agy-cli/claude-opus-5-5" }), "claude-opus-5-5");

  assert.equal(formatCost(0), "");
  assert.equal(formatCost(-1), "");
  assert.equal(formatCost(0.042), "$0.042");
  assert.equal(formatCost(68.361), "$68.36");
  assert.equal(formatTokens(1_000_000), "1M");
  assert.equal(formatTokens(1_048_576), "1.05M");

  assert.equal(renderContextBar(33.38, theme).colorToken, "accent");
  assert.equal(stripVTControlCharacters(renderContextBar(33.38, theme).percentText), "33.4%");
  assert.equal(renderContextBar(76, theme).colorToken, "warning");
  assert.equal(renderContextBar(94, theme).colorToken, "error");
  assert.equal(renderContextBar(null, theme).colorToken, "dim");

  const totals = collectSessionUsageTotals([
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 2000, output: 1200, cacheRead: 18000, cacheWrite: 0, cost: { total: 68.361 } },
      },
    },
  ]);

  // 140 cols: single sleek line with normal cache hit rate, 10-cell hairline bar, 1-decimal %, accurate 1.05M window, and cost
  const wide = renderFooterLines({
    width: 140,
    cwd: "C:/Users/Lenovo/rhine-pi-extensions",
    branch: "main",
    model: { id: "google-vertex/gemini-4-neon", name: "Gemini 4 Neon · Antigravity (local agy CLI)", provider: "magpie", reasoning: true, contextWindow: 1_048_576 },
    thinkingLevel: "high",
    contextUsage: { tokens: 350_000, contextWindow: 1_048_576, percent: (350_000 / 1_048_576) * 100 },
    usageTotals: totals,
    extensionStatuses: new Map(),
    theme,
  });
  assert.equal(wide.length, 1);
  assert.doesNotMatch(wide[0], /\x1b\[(?:48;|4[0-7]m)/);
  assert.ok(visibleWidth(wide[0]) <= 140);
  const widePlain = stripVTControlCharacters(wide[0]);
  assert.match(widePlain, /rhine-pi-extensions · main/);
  assert.match(widePlain, /Gemini 4 Neon · high/);
  assert.match(widePlain, /缓存 90\.0%/);
  assert.match(widePlain, /━━━───────  33\.4% · 350k\/1\.05M · \$68\.36/);
  assert.doesNotMatch(widePlain, /Antigravity|local agy CLI/);

  // 60 cols: sheds bar & token ratio while keeping 1-decimal percentage and cost visible
  const narrow = renderFooterLines({
    width: 60,
    cwd: "C:/Users/Lenovo/rhine-pi-extensions",
    branch: "main",
    model: { id: "google-vertex/gemini-4-neon", name: "Gemini 4 Neon · Antigravity (local agy CLI)", provider: "magpie", reasoning: true, contextWindow: 1_048_576 },
    thinkingLevel: "high",
    contextUsage: { tokens: 350_000, contextWindow: 1_048_576, percent: (350_000 / 1_048_576) * 100 },
    usageTotals: totals,
    extensionStatuses: new Map(),
    theme,
  });
  assert.equal(narrow.length, 1);
  assert.ok(visibleWidth(narrow[0]) <= 60);
  const narrowPlain = stripVTControlCharacters(narrow[0]);
  assert.match(narrowPlain, /33\.4% · \$68\.36/);

  // Low cache hit (< 25% on >= 10k prompt) surfaces warning + extension status adds 2nd line
  const lowCacheTotals = collectSessionUsageTotals([
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 18000, output: 500, cacheRead: 2000, cacheWrite: 0, cost: { total: 1.25 } },
      },
    },
  ]);
  const anomalous = renderFooterLines({
    width: 120,
    cwd: "C:/Users/Lenovo/rhine-pi-extensions",
    branch: "main",
    model: { id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, contextWindow: 1_000_000 },
    thinkingLevel: "high",
    contextUsage: { tokens: 910_000, contextWindow: 1_000_000, percent: 91 },
    usageTotals: lowCacheTotals,
    extensionStatuses: new Map([["subagents", "2 个子代理运行中"]]),
    theme,
  });
  assert.equal(anomalous.length, 2);
  assert.match(stripVTControlCharacters(anomalous[0]), /缓存 10\.0%/);
  assert.match(stripVTControlCharacters(anomalous[0]), /91\.0% · 910k\/1M · \$1\.25/);
  assert.match(stripVTControlCharacters(anomalous[1]), /2 个子代理运行中/);
});

test("installs via official ctx.ui.setFooter in TUI mode, cycles thinking on click, and restores on session_shutdown", async () => {
  const listeners = new Map();
  let thinkingLevel = "medium";
  piUiFooterExtension({
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (lvl) => {
      thinkingLevel = lvl;
    },
  });

  const geminiMap = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
  assert.deepEqual(
    getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap: geminiMap }),
    ["low", "medium", "high", "xhigh"],
  );
  assert.equal(nextThinkingLevel({ reasoning: true, thinkingLevelMap: geminiMap }, "xhigh"), "low");

  let installedFactory;
  let unsubscribed = false;
  let renderRequested = 0;

  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    model: {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: "antigravity",
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: geminiMap,
    },
    getContextUsage: () => ({ tokens: 120_000, contextWindow: 1_000_000, percent: 12 }),
    sessionManager: {
      getCwd: () => process.cwd(),
      getSessionName: () => undefined,
      getEntries: () => [],
      getLeafId: () => "leaf-1",
    },
    ui: {
      setFooter(factory) {
        installedFactory = factory;
      },
    },
  };

  for (const fn of listeners.get("session_start") ?? []) await fn({}, ctx);
  assert.equal(typeof installedFactory, "function");

  let onBranchCb;
  const comp = installedFactory(
    { requestRender: () => { renderRequested++; } },
    theme,
    {
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map(),
      getAvailableProviderCount: () => 1,
      onBranchChange(cb) {
        onBranchCb = cb;
        return () => { unsubscribed = true; };
      },
    },
  );
  const rendered = comp.render(100).map(stripVTControlCharacters);
  assert.equal(rendered.length, 1);
  assert.match(rendered[0], /main/);
  assert.match(rendered[0], /Gemini 4 Neon · medium/);
  assert.match(rendered[0], /━─────────  12\.0%/);

  // Clicking on the thinking level label cycles medium -> high without stealing focus
  const { hitZones } = renderFooterWithHitZones({
    width: 100,
    cwd: ctx.cwd,
    branch: "main",
    model: ctx.model,
    thinkingLevel,
    contextUsage: ctx.getContextUsage(),
    usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    extensionStatuses: new Map(),
    theme,
  });
  assert.ok(hitZones.thinking);
  const clickMiss = comp.handleMouse({ type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 23, width: 100, height: 1, shift: false, alt: false, ctrl: false });
  assert.equal(clickMiss, undefined);
  assert.equal(thinkingLevel, "medium");

  const clickHit = comp.handleMouse({
    type: "click",
    button: "left",
    x: hitZones.thinking.start + 1,
    y: 0,
    screenX: hitZones.thinking.start + 1,
    screenY: 23,
    width: 100,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(clickHit?.handled, true);
  assert.equal(clickHit?.focus, false);
  assert.equal(thinkingLevel, "high");
  assert.match(stripVTControlCharacters(comp.render(100)[0]), /Gemini 4 Neon · high/);

  onBranchCb();
  assert.equal(renderRequested, 2);
  comp.dispose();
  assert.equal(unsubscribed, true);

  for (const fn of listeners.get("session_shutdown") ?? []) await fn({}, ctx);
  assert.equal(installedFactory, undefined);
});
