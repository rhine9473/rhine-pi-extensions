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

const { default: piUiTurnTimeExtension, renderTurnTimeLine } = await jiti.import(
  path.join(here, "index.ts"),
);

test("renders completed, aborted, error, and legacy turn-time dividers cleanly within width", () => {
  const completed = renderTurnTimeLine({ ms: 32_000, outcome: "completed" }, 60, theme);
  const aborted = renderTurnTimeLine({ ms: 40_000, outcome: "aborted" }, 60, theme);
  const failed = renderTurnTimeLine({ ms: 12_000, outcome: "error" }, 60, theme);
  const legacy = renderTurnTimeLine({ ms: 90_000 }, 60, theme);

  for (const line of [completed, aborted, failed, legacy]) {
    assert.ok(visibleWidth(line) <= 60);
    assert.doesNotMatch(line, /\x1b\[(?:48;|4[0-7]m)/);
  }

  assert.match(stripVTControlCharacters(completed), /^ ── ✓ 耗时 32s ─+$/);
  assert.match(stripVTControlCharacters(aborted), /^ ── ■ 已中止 · 40s ─+$/);
  assert.match(stripVTControlCharacters(failed), /^ ── ✕ 出错 · 12s ─+$/);
  assert.match(stripVTControlCharacters(legacy), /^ ── ✓ 耗时 1m30s ─+$/);
});

test("records accurate outcome on agent_settled across completed, aborted, and error runs", async (t) => {
  const listeners = new Map();
  const appended = [];
  let registeredRenderer;

  piUiTurnTimeExtension({
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    registerEntryRenderer(type, fn) {
      if (type === "turn-time") registeredRenderer = fn;
    },
    appendEntry(type, data) {
      appended.push({ type, data });
    },
  });

  const emit = async (event, payload = {}, ctx = {}) => {
    for (const fn of listeners.get(event) ?? []) {
      await fn(payload, ctx);
    }
  };

  let fakeNow = 10_000;
  const realNow = Date.now;
  Date.now = () => fakeNow;
  t.after(() => {
    Date.now = realNow;
  });

  // 1. Sub-second run is suppressed
  await emit("agent_start");
  fakeNow += 500;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  await emit("agent_settled", { aborted: false });
  assert.equal(appended.length, 0);

  // 2. Normal completed run
  await emit("agent_start");
  fakeNow += 5_000;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  await emit("agent_settled", { aborted: false });
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0].data, { ms: 5_000, outcome: "completed" });

  // 3. Aborted run via Escape (event.aborted = true)
  await emit("agent_start");
  fakeNow += 12_000;
  await emit("agent_settled", { aborted: true });
  assert.equal(appended.length, 2);
  assert.deepEqual(appended[1].data, { ms: 12_000, outcome: "aborted" });

  // 4. Error run via assistant stopReason="error"
  await emit("agent_start");
  fakeNow += 7_000;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
  await emit("agent_settled", { aborted: false });
  assert.equal(appended.length, 3);
  assert.deepEqual(appended[2].data, { ms: 7_000, outcome: "error" });

  // Verify entry renderer outputs matching symbols for each recorded entry
  assert.equal(typeof registeredRenderer, "function");
  assert.match(
    stripVTControlCharacters(registeredRenderer({ data: appended[1].data }, {}, theme).render(60)[0]),
    /■ 已中止 · 12s/,
  );
  assert.match(
    stripVTControlCharacters(registeredRenderer({ data: appended[2].data }, {}, theme).render(60)[0]),
    /✕ 出错 · 7s/,
  );
});
