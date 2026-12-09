import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

const hostRoot =
  process.env.PI_TEST_HOST ||
  (process.env.APPDATA
    ? path.join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent")
    : path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent"));

const { createJiti } = await import(
  pathToFileURL(path.join(hostRoot, "dist/core/extensions/jiti-loader.js")).href
);
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(hostRoot, "dist/index.js"),
  },
});

const {
  default: piToolAgyCompactExtension,
  DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS,
  formatTokensShort,
  isAgyModel,
  parseThresholdTokens,
  resolveInitialThreshold,
} = await jiti.import(path.join(here, "index.ts"));

function createHarness() {
  const listeners = new Map();
  const commands = new Map();
  piToolAgyCompactExtension({
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  });

  const emit = async (event, payload = {}, ctx = {}) => {
    for (const fn of listeners.get(event) ?? []) {
      await fn(payload, ctx);
    }
  };

  return { emit, commands };
}

function makeCtx(overrides = {}) {
  const notices = [];
  const compactCalls = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    model: { provider: "magpie", id: "agy-cli/gemini-4-neon" },
    ui: {
      notify(message, level = "info") {
        notices.push({ message, level });
      },
    },
    sessionManager: {
      getLeafId: () => "leaf-1",
    },
    getContextUsage: () => ({ tokens: 460_000, contextWindow: 1_048_576, percent: 43.9 }),
    compact(options) {
      compactCalls.push(options);
    },
    ...overrides,
  };
  return { ctx, notices, compactCalls };
}

test("matches agy-cli models and parses threshold values cleanly", () => {
  assert.equal(isAgyModel({ provider: "magpie", id: "agy-cli/gemini-4-neon" }), true);
  assert.equal(isAgyModel({ provider: "agy-cli", id: "gemini-4-hydrogen" }), true);
  assert.equal(isAgyModel({ provider: "magpie", id: "codex/gpt-6-luna" }), false);
  assert.equal(isAgyModel(undefined), false);

  assert.equal(parseThresholdTokens("450k"), 450_000);
  assert.equal(parseThresholdTokens("480K"), 480_000);
  assert.equal(parseThresholdTokens("0.45m"), 450_000);
  assert.equal(parseThresholdTokens("450_000"), 450_000);
  assert.equal(parseThresholdTokens("40k"), null);
  assert.equal(parseThresholdTokens("abc"), null);

  assert.equal(resolveInitialThreshold({}), DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS);
  assert.equal(resolveInitialThreshold({ PI_AGY_COMPACT_THRESHOLD: "420k" }), 420_000);
  assert.equal(
    resolveInitialThreshold({ PI_AGY_COMPACT_THRESHOLD: "invalid" }),
    DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS,
  );
  assert.equal(formatTokensShort(450_000), "450k");
  assert.equal(formatTokensShort(1_050_000), "1.05M");
});

test("triggers Pi compaction on agent_settled only for agy-cli models at or above 450k", async () => {
  const { emit } = createHarness();

  // Below threshold: no compaction
  {
    const { ctx, compactCalls } = makeCtx({
      getContextUsage: () => ({ tokens: 449_999, contextWindow: 1_048_576, percent: 42.9 }),
    });
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 0);
  }

  // Non-agy model above threshold: no compaction
  {
    const { ctx, compactCalls } = makeCtx({
      model: { provider: "magpie", id: "codex/gpt-6-luna" },
      getContextUsage: () => ({ tokens: 500_000, contextWindow: 1_048_576, percent: 47.7 }),
    });
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 0);
  }

  // Print/json non-interactive mode: no compaction
  {
    const { ctx, compactCalls } = makeCtx({ mode: "print" });
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 0);
  }

  // Aborted run: no compaction
  {
    const { ctx, compactCalls } = makeCtx();
    await emit("agent_settled", { aborted: true }, ctx);
    assert.equal(compactCalls.length, 0);
  }

  // agy-cli model >= 450k on settled TUI run: triggers compaction once
  {
    const { ctx, notices, compactCalls } = makeCtx();
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 1);
    assert.match(notices[0].message, /460k.*450k/);

    // Duplicate event while compacting is ignored
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 1);

    // Failed compaction on the same leaf does not immediately retry in a loop
    compactCalls[0].onError(new Error("network error"));
    await emit("agent_settled", { aborted: false }, ctx);
    assert.equal(compactCalls.length, 1);

    // Next leaf allows retry and completes cleanly
    const next = makeCtx({
      sessionManager: { getLeafId: () => "leaf-2" },
    });
    await emit("agent_settled", { aborted: false }, next.ctx);
    assert.equal(next.compactCalls.length, 1);
    next.compactCalls[0].onComplete();
    assert.match(next.notices.at(-1).message, /自动压缩完成/);
  }
});

test("supports /agy-compact command for status, toggling, threshold updates, and manual trigger", async () => {
  const { emit, commands } = createHarness();
  const cmd = commands.get("agy-compact");
  assert.ok(cmd);

  const { ctx, notices, compactCalls } = makeCtx({
    getContextUsage: () => ({ tokens: 430_000, contextWindow: 1_048_576, percent: 41.0 }),
  });

  await cmd.handler("", ctx);
  assert.match(notices.at(-1).message, /450k/);

  await cmd.handler("420k", ctx);
  assert.match(notices.at(-1).message, /420k/);

  // 430k now triggers because threshold was lowered to 420k
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(compactCalls.length, 1);
  compactCalls[0].onComplete();

  // Disable via /agy-compact off
  await cmd.handler("off", ctx);
  await emit("agent_settled", { aborted: false }, ctx);
  assert.equal(compactCalls.length, 1);

  // Manual trigger via /agy-compact now
  await cmd.handler("now 保留关键接口路径", ctx);
  assert.equal(compactCalls.length, 2);
  assert.equal(compactCalls[1].customInstructions, "保留关键接口路径");
  compactCalls[1].onComplete();
});
