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
  SubagentStripWidget,
  computeSubagentDetailRows,
  describeSubagentActivity,
  extractThinkingCandidate,
  extractToolTarget,
  selectSubagentStripEntry,
  subagentStripEntryKey,
} = await jiti.import(path.join(here, "navigation.ts"));

const { BelowEditorStripState } = await jiti.import(
  path.join(repoRoot, "shared/below-editor-navigation.ts"),
);

const { SubagentDashboard } = await jiti.import(
  path.join(here, "src/ui/takeover.ts"),
);

function makeSnap(overrides = {}) {
  const now = Date.now();
  return {
    id: "sa-1",
    origin: "model",
    backend: "pi",
    title: "计量与算法审查",
    prompt: "audit metering",
    cwd: "C:/repo",
    status: "running",
    createdAt: now - 30_000,
    meta: { backend: "pi", modelLabel: "gemini-4-neon", contextWindow: 524_288 },
    usage: { tokens: 50_000, contextWindow: 524_288 },
    spend: { input: 100_000, output: 1_200, cacheRead: 80_000, cacheWrite: 0 },
    transcript: [],
    transcriptVersion: 1,
    liveTools: [],
    queued: [],
    finalText: "",
    turns: 1,
    ...overrides,
  };
}

test("computeSubagentDetailRows scales with terminal height and enforces bounds", () => {
  assert.equal(computeSubagentDetailRows(10), 0);
  assert.equal(computeSubagentDetailRows(12), 0);
  assert.equal(computeSubagentDetailRows(14), 2);
  assert.equal(computeSubagentDetailRows(16), 3);
  assert.equal(computeSubagentDetailRows(18), 4);
  assert.equal(computeSubagentDetailRows(22), 6);
  assert.equal(computeSubagentDetailRows(40), 6);
  assert.equal(computeSubagentDetailRows(undefined), 6);
});

test("extractToolTarget handles valid JSON, truncated 4KB JSON, and strips terminal escapes", () => {
  assert.equal(
    extractToolTarget(
      "read",
      JSON.stringify({ path: "C:/repo/apps/meter/gas_meter.c", offset: 120, limit: 121 }),
      "C:/repo",
    ),
    "meter/gas_meter.c:120-240",
  );

  // Truncated JSON payload (no closing quote/brace)
  assert.equal(
    extractToolTarget(
      "write",
      '{"path":"src/storage/flash_manager.c","content":"lots of truncated bytes...',
      "C:/repo",
    ),
    "storage/flash_manager.c",
  );

  // Bash command with ANSI escape sequence injection
  const target = extractToolTarget(
    "bash",
    '{"command":"grep -rn \\"flash_write\\" \\u001b[31msrc/\\u001b[0m\\nsecond line"}',
  );
  assert.ok(target);
  assert.equal(target.includes("\u001b"), false);
  assert.match(target, /grep -rn "flash_write" src\//);

  // Codemode summary or nested tool fallback
  assert.equal(
    extractToolTarget("codemode", '{"code":"await tools.read({path:\\"a.c\\"})"}'),
    "read",
  );
});

test("describeSubagentActivity covers tool parallelism, thinking dwell lock, waiting, and terminal outcomes", () => {
  // Parallel tools of same name
  const parallelSnap = makeSnap({
    liveTools: [
      { toolId: "t1", name: "read", argsPreview: '{"path":"src/flash_manager.c"}' },
      { toolId: "t2", name: "read", argsPreview: '{"path":"src/ota.c"}' },
      { toolId: "t3", name: "read", argsPreview: '{"path":"src/crc.c"}' },
    ],
  });
  const parallelAct = describeSubagentActivity(parallelSnap, 1_000);
  assert.equal(parallelAct.kind, "tool");
  assert.equal(parallelAct.toolName, "read");
  assert.equal(parallelAct.toolMultiplier, "×3");
  assert.equal(parallelAct.detail, "src/flash_manager.c");
  assert.equal(parallelAct.extraCount, "+2");

  // Streaming text returns static phrase without token tail flicker
  const writingSnap = makeSnap({
    liveAssistant: { text: "partial markdown **token", thinking: "" },
  });
  assert.deepEqual(describeSubagentActivity(writingSnap, 1_000), {
    kind: "writing",
    detail: "撰写回复…",
  });

  // Incomplete thinking falls back to static label
  assert.equal(extractThinkingCandidate("Still forming an incomplete clause without punctuation"), undefined);
  const cache = new Map();
  const incompleteThinkingSnap = makeSnap({
    id: "sa-think",
    liveAssistant: { text: "", thinking: "Checking without closing" },
  });
  assert.deepEqual(describeSubagentActivity(incompleteThinkingSnap, 1_000, cache), {
    kind: "thinking",
    detail: "思考中…",
  });

  // Closed bold heading updates hint and dwells for at least 2000ms
  const heading1 = makeSnap({
    id: "sa-think",
    liveAssistant: {
      text: "",
      thinking: "**检查 at_modem 重传状态机**\n正在看重试计数",
    },
  });
  assert.deepEqual(describeSubagentActivity(heading1, 1_000, cache), {
    kind: "thinking",
    detail: "思考 · 检查 at_modem 重传状态机",
  });

  const heading2 = makeSnap({
    id: "sa-think",
    liveAssistant: {
      text: "",
      thinking:
        "**检查 at_modem 重传状态机**\n" +
        "a".repeat(300) +
        "\n**核对断电掉帧恢复逻辑**\n细节",
    },
  });
  // Within 2s dwell window: keeps previous hint
  assert.deepEqual(describeSubagentActivity(heading2, 2_500, cache), {
    kind: "thinking",
    detail: "思考 · 检查 at_modem 重传状态机",
  });
  // After 2s dwell window: switches to new heading
  assert.deepEqual(describeSubagentActivity(heading2, 3_100, cache), {
    kind: "thinking",
    detail: "思考 · 核对断电掉帧恢复逻辑",
  });

  // Waiting between turns references last completed tool
  const waitingSnap = makeSnap({
    liveTools: [
      {
        toolId: "t1",
        name: "read",
        argsPreview: '{"path":"src/gas_meter.c","offset":10,"limit":20}',
        done: true,
      },
    ],
  });
  assert.deepEqual(describeSubagentActivity(waitingSnap, 1_000), {
    kind: "waiting",
    detail: "等待 · read src/gas_meter.c:10-29",
  });

  // Settled outcomes distinguish done / interrupted / failed
  assert.deepEqual(describeSubagentActivity(makeSnap({ status: "done" })), {
    kind: "done",
    detail: "完成",
  });
  assert.deepEqual(
    describeSubagentActivity(makeSnap({ status: "error", outcome: "interrupted", errorText: "aborted" })),
    { kind: "aborted", detail: "已中止" },
  );
  assert.deepEqual(
    describeSubagentActivity(
      makeSnap({ status: "error", outcome: "failed", errorText: "\u001b[31m429 Too Many Requests\u001b[0m\nstack" }),
    ),
    { kind: "error", detail: "429 Too Many Requests" },
  );
});

test("SubagentStripWidget enforces height budget, overflow merging, batch collapse, and width safety", () => {
  const now = Date.now();
  const baseSubs = [
    makeSnap({
      id: "sa-1",
      title: "计量与算法审查",
      createdAt: now - 90_000,
      liveTools: [{ toolId: "t1", name: "read", argsPreview: '{"path":"gas_meter.c","offset":120,"limit":121}' }],
    }),
    makeSnap({
      id: "sa-2",
      title: "存储与OTA审查",
      createdAt: now - 85_000,
      usage: { tokens: 410_000, contextWindow: 524_288 }, // 78% ctx alert
      liveTools: [{ toolId: "t2", name: "bash", argsPreview: '{"command":"grep -rn flash_write src/"}' }],
    }),
    makeSnap({
      id: "sa-3",
      title: "通讯协议审查",
      createdAt: now - 80_000,
      liveAssistant: { text: "", thinking: "**检查 at_modem 重传状态机**\n细节" },
    }),
    makeSnap({
      id: "sa-4",
      title: "调度与HAL审查",
      createdAt: now - 75_000,
      status: "done",
      settledAt: now - 10_000,
    }),
    makeSnap({
      id: "sa-5",
      title: "中断与休眠审查",
      createdAt: now - 70_000,
      status: "error",
      outcome: "interrupted",
      settledAt: now - 5_000,
    }),
    makeSnap({
      id: "sa-6",
      title: "固件签名核查",
      createdAt: now - 65_000,
      liveTools: [{ toolId: "t6", name: "edit", argsPreview: '{"path":"boot_sign.c"}' }],
    }),
  ];

  let activeSubs = baseSubs;
  let compact = false;
  const tui = { terminal: { rows: 18 }, requestRender() {} };
  const stripState = new BelowEditorStripState();
  const widget = new SubagentStripWidget(tui, theme, stripState, () =>
    selectSubagentStripEntry(activeSubs, 0, { compact }),
  );

  // 18-row terminal => budget 4 detail rows + 1 header = 5 rows total; overflow merged in header
  const lines100 = widget.render(100);
  assert.equal(lines100.length, 5);
  const plain100 = lines100.map((l) => stripVTControlCharacters(l));
  assert.match(plain100[0], /subagents/);
  assert.match(plain100[0], /4 running/);
  assert.match(plain100[0], /… 2 more/);
  assert.doesNotMatch(plain100[0], /cached|in ·/, "header must not display per-subagent spend");
  for (const line of lines100) {
    assert.ok(visibleWidth(line) <= 99, `line width ${visibleWidth(line)} exceeds safeWidth 99`);
    assert.equal(stripVTControlCharacters(line).includes("├"), false, "no tree connectors");
    assert.equal(stripVTControlCharacters(line).includes("└"), false, "no tree connectors");
  }
  assert.match(plain100[1], /read gas_meter\.c:120-240/);
  assert.match(plain100[2], /78% ctx/);
  assert.match(plain100[3], /思考 · 检查 at_modem 重传状态机/);

  // Narrow width (60 cols): stays within 59 cols without wrapping
  const lines60 = widget.render(60);
  assert.equal(lines60.length, 5);
  for (const line of lines60) {
    assert.ok(visibleWidth(line) <= 59, `narrow line width ${visibleWidth(line)} > 59`);
  }

  // Ultra-narrow (< 40 cols): collapses to 1 line
  const lines36 = widget.render(36);
  assert.equal(lines36.length, 1);
  assert.ok(visibleWidth(lines36[0]) <= 35);

  // While /subagents dashboard is open (compact=true): collapses to 1 line
  compact = true;
  const linesCompact = widget.render(100);
  assert.equal(linesCompact.length, 1);
  compact = false;

  // Single subagent: 1 line WITH live activity
  activeSubs = [baseSubs[0]];
  const singleLines = widget.render(100);
  assert.equal(singleLines.length, 1);
  const singlePlain = stripVTControlCharacters(singleLines[0]);
  assert.match(singlePlain, /计量与算法审查/);
  assert.match(singlePlain, /read gas_meter\.c:120-240/);
  assert.ok(visibleWidth(singleLines[0]) <= 99);

  // Entire batch settled: collapses to 1 summary row
  activeSubs = [
    makeSnap({ id: "s1", status: "done", settledAt: now - 2_000 }),
    makeSnap({ id: "s2", status: "error", outcome: "failed", settledAt: now - 1_000 }),
  ];
  const settledLines = widget.render(100);
  assert.equal(settledLines.length, 1);
  const settledPlain = stripVTControlCharacters(settledLines[0]);
  assert.match(settledPlain, /1 failed/);
  assert.match(settledPlain, /1 done/);

  // subagentStripEntryKey ignores streaming text changes, reacts to status/compact changes
  const entryA = selectSubagentStripEntry([baseSubs[0]], 0, { compact: false });
  const entryAUpdatedText = selectSubagentStripEntry(
    [{ ...baseSubs[0], liveAssistant: { text: "more tokens", thinking: "" } }],
    0,
    { compact: false },
  );
  const entryACompact = selectSubagentStripEntry([baseSubs[0]], 0, { compact: true });
  assert.equal(subagentStripEntryKey(entryA), subagentStripEntryKey(entryAUpdatedText));
  assert.notEqual(subagentStripEntryKey(entryA), subagentStripEntryKey(entryACompact));

  widget.dispose();
});

test("SubagentDashboard displays live activity, omits pi backend noise, uses unified glyphs, and throttles subscribes", async () => {
  const now = Date.now();
  const subs = [
    makeSnap({
      id: "sa-1",
      title: "计量审查",
      createdAt: now - 40_000,
      liveTools: [{ toolId: "t1", name: "read", argsPreview: '{"path":"gas_meter.c"}' }],
    }),
    makeSnap({
      id: "sa-2",
      title: "休眠审查",
      createdAt: now - 30_000,
      status: "error",
      outcome: "interrupted",
      settledAt: now - 5_000,
    }),
    makeSnap({
      id: "sa-3",
      title: "通讯审查",
      createdAt: now - 20_000,
      status: "error",
      outcome: "failed",
      errorText: "429 rate limited",
      settledAt: now - 2_000,
    }),
  ];

  let listener;
  let renderCount = 0;
  const tui = {
    terminal: { rows: 24 },
    requestRender() {
      renderCount++;
    },
  };
  const keybindings = {
    getKeys() {
      return ["esc"];
    },
    matches() {
      return false;
    },
  };
  const view = {
    list() {
      return subs;
    },
    subscribe(fn) {
      listener = fn;
      return () => {};
    },
    requestAbort() {},
  };

  const dashboard = new SubagentDashboard(
    tui,
    theme,
    keybindings,
    view,
    { index: 0 },
    () => {},
  );

  const rendered = dashboard.render(100).map((l) => stripVTControlCharacters(l));
  const body = rendered.join("\n");
  assert.match(body, /read gas_meter\.c/);
  assert.match(body, /■\s+休眠审查.*已中止/);
  assert.match(body, /✕\s+通讯审查.*429 rate limited/);
  assert.doesNotMatch(body, /· pi ·/, "constant backend 'pi' should be omitted");

  // Rapid burst of 20 token notifications should coalesce to 1 throttled render
  // (wait 100ms: after the 80ms throttle fires, before the 120ms spinner tick).
  renderCount = 0;
  for (let i = 0; i < 20; i++) {
    listener?.();
  }
  assert.equal(renderCount, 0, "should not synchronously repaint on every token");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(renderCount, 1, "burst should coalesce into a single throttled render");

  dashboard.dispose();
});
