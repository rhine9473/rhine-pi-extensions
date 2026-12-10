import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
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
  computeAgyReserveTokens,
  formatTokensShort,
  isAgyModel,
  parseThresholdTokens,
  resolveInitialThreshold,
  syncAgyModelOverrides,
} = await jiti.import(path.join(here, "index.ts"));

function createHarness() {
  const handlers = new Map();
  const commands = new Map();

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };

  piToolAgyCompactExtension(pi);
  return {
    commands,
    emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) {
        fn(payload, ctx);
      }
    },
  };
}

test("matches agy-cli models and computes reserveTokens cleanly", () => {
  assert.equal(DEFAULT_AGY_COMPACT_THRESHOLD_TOKENS, 450_000);
  assert.equal(isAgyModel({ provider: "magpie", id: "agy-cli/gemini-4-neon" }), true);
  assert.equal(isAgyModel({ provider: "agy-cli", id: "gemini-4-hydrogen" }), true);
  assert.equal(isAgyModel({ provider: "magpie", id: "codex/gpt-6-luna" }), false);
  assert.equal(isAgyModel({ provider: "magpie", id: "google-vertex/gemini-4-argon" }), false);
  assert.equal(isAgyModel(undefined), false);

  assert.equal(parseThresholdTokens("450k"), 450_000);
  assert.equal(parseThresholdTokens("0.5m"), 500_000);
  assert.equal(parseThresholdTokens("10k"), null);
  assert.equal(resolveInitialThreshold({ PI_AGY_COMPACT_THRESHOLD: "480k" }), 480_000);
  assert.equal(resolveInitialThreshold({ PI_AGY_COMPACT_THRESHOLD: "bad" }), 450_000);
  assert.equal(formatTokensShort(450_000), "450k");

  assert.equal(computeAgyReserveTokens(1_048_576, 450_000), 598_576);
  assert.equal(computeAgyReserveTokens(1_000_000, 450_000), 550_000);
  assert.equal(computeAgyReserveTokens(272_000, 450_000), null);
});

test("syncAgyModelOverrides adds only missing agy-cli overrides, preserves user config and line endings", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-compact-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, "settings.json");

  const initial = {
    defaultProvider: "magpie",
    compaction: {
      modelOverrides: {
        "magpie/agy-cli/gemini-4-neon": { reserveTokens: 500_000 },
        "magpie/agy-cli/claude-opus-5-5": { keepRecentTokens: 25_000 },
      },
    },
  };
  fs.writeFileSync(settingsPath, JSON.stringify(initial, null, 2), "utf8");

  const models = [
    { provider: "magpie", id: "agy-cli/gemini-4-neon", contextWindow: 1_048_576 },
    { provider: "magpie", id: "agy-cli/gemini-4-hydrogen", contextWindow: 1_048_576 },
    { provider: "magpie", id: "agy-cli/claude-opus-5-5", contextWindow: 1_000_000 },
    { provider: "magpie", id: "codex/gpt-6-luna", contextWindow: 272_000 },
    { provider: "magpie", id: "google-vertex/gemini-4-argon", contextWindow: 1_048_576 },
  ];

  const first = syncAgyModelOverrides(models, 450_000, settingsPath);
  assert.deepEqual(first.added, [
    "magpie/agy-cli/gemini-4-hydrogen",
    "magpie/agy-cli/claude-opus-5-5",
  ]);

  const savedRaw = fs.readFileSync(settingsPath, "utf8");
  assert.equal(savedRaw.includes("\r\n"), false);
  const saved = JSON.parse(savedRaw);
  assert.equal(saved.defaultProvider, "magpie");
  // Existing user override is untouched.
  assert.deepEqual(saved.compaction.modelOverrides["magpie/agy-cli/gemini-4-neon"], {
    reserveTokens: 500_000,
  });
  // Missing reserveTokens is filled while keeping existing keepRecentTokens.
  assert.deepEqual(saved.compaction.modelOverrides["magpie/agy-cli/claude-opus-5-5"], {
    keepRecentTokens: 25_000,
    reserveTokens: 550_000,
  });
  assert.deepEqual(saved.compaction.modelOverrides["magpie/agy-cli/gemini-4-hydrogen"], {
    reserveTokens: 598_576,
  });
  assert.equal(saved.compaction.modelOverrides["magpie/codex/gpt-6-luna"], undefined);
  assert.equal(saved.compaction.modelOverrides["magpie/google-vertex/gemini-4-argon"], undefined);

  // Re-running is a no-op.
  const second = syncAgyModelOverrides(models, 450_000, settingsPath);
  assert.deepEqual(second.added, []);

  // Malformed settings.json is never overwritten.
  const brokenPath = path.join(dir, "broken.json");
  fs.writeFileSync(brokenPath, "{ invalid json", "utf8");
  const brokenRes = syncAgyModelOverrides(models, 450_000, brokenPath);
  assert.deepEqual(brokenRes.added, []);
  assert.equal(fs.readFileSync(brokenPath, "utf8"), "{ invalid json");
});

test("extension registers no custom slash command and only falls back on agent_settled for newly added agy models", (t) => {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-compact-agent-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  // Pre-seed one model as already configured in settings.json.
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify(
      {
        compaction: {
          modelOverrides: {
            "magpie/agy-cli/gemini-4-neon": { reserveTokens: 598_576 },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const harness = createHarness();
  assert.equal(harness.commands.size, 0, "should not register any custom slash command");

  const notifications = [];
  let compactCalls = 0;
  let activeModel = { provider: "magpie", id: "agy-cli/gemini-4-neon", contextWindow: 1_048_576 };
  const allModels = [
    activeModel,
    { provider: "magpie", id: "agy-cli/gemini-5-new", contextWindow: 1_048_576 },
  ];

  const ctx = {
    mode: "tui",
    hasUI: true,
    get model() {
      return activeModel;
    },
    modelRegistry: {
      getAll() {
        return allModels;
      },
    },
    sessionManager: {
      getLeafId() {
        return "leaf-1";
      },
    },
    getContextUsage() {
      return { tokens: 460_000, contextWindow: 1_048_576, percent: 43.8 };
    },
    ui: {
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
    compact(opts) {
      compactCalls++;
      opts?.onComplete?.();
    },
  };

  harness.emit("session_start", { type: "session_start" }, ctx);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].message, /1 个新 agy-cli 模型/);

  // Already-configured model relies on Pi native compaction; extension does not double-trigger.
  harness.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
  assert.equal(compactCalls, 0);

  // Newly added model (not yet loaded into SettingsManager) gets one-session fallback on agent_settled.
  activeModel = allModels[1];
  harness.emit("model_select", { type: "model_select", model: activeModel }, ctx);
  harness.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
  assert.equal(compactCalls, 1);
});
