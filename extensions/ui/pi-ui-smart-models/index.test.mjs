import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

await import(
  pathToFileURL(path.join(repoRoot, "scripts/register-ts.mjs")).href
);

test("smart-models groups by upstream, cleans names, and remembers thinking levels per model", async (t) => {
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const tempAgentDir = mkdtempSync(path.join(tmpdir(), "smart-models-check-"));
  process.env.PI_CODING_AGENT_DIR = tempAgentDir;
  t.after(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    rmSync(tempAgentDir, { recursive: true, force: true });
  });

  const {
    applyModel,
    displayModelName,
    groupModels,
    loadModelThinkingLevel,
    modelSource,
  } = await import(pathToFileURL(path.join(here, "index.ts")).href);

  const hydro = {
    provider: "antigravity",
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen (Antigravity)",
    contextWindow: 1048576,
    reasoning: true,
  };
  const neon = {
    provider: "antigravity",
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (Antigravity)",
    contextWindow: 1048576,
    reasoning: true,
  };
  const flash = {
    provider: "antigravity",
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash (Antigravity)",
    contextWindow: 1048576,
    reasoning: true,
  };

  assert.equal(modelSource(hydro).name, "Antigravity");
  assert.equal(displayModelName(hydro), "Gemini 4 Hydrogen");
  const grouped = groupModels([flash, neon, hydro]);
  assert.deepEqual(
    grouped[0].models.map((m) => displayModelName(m)),
    ["Gemini 4 Hydrogen", "Gemini 4 Neon", "Gemini 3.8 Flash"],
  );

  let currentModel = hydro;
  let currentThinking = "high";
  const fakePi = {
    getThinkingLevel: () => currentThinking,
    setThinkingLevel: (lvl) => {
      currentThinking = lvl;
    },
    setModel: async (m) => {
      currentModel = m;
      return true;
    },
  };
  const fakeCtx = {
    get model() {
      return currentModel;
    },
    ui: { notify: () => {} },
  };

  // Switching from hydro (high) to neon with explicit medium remembers both models' levels.
  await applyModel(fakePi, fakeCtx, neon, "medium");
  assert.equal(currentModel.id, "gemini-4-neon");
  assert.equal(currentThinking, "medium");
  assert.equal(loadModelThinkingLevel(hydro), "high");
  assert.equal(loadModelThinkingLevel(neon), "medium");

  // Switching back to hydro without explicit thinking restores "high".
  await applyModel(fakePi, fakeCtx, hydro);
  assert.equal(currentModel.id, "gemini-4-hydrogen");
  assert.equal(currentThinking, "high");

  // Switching back to neon without explicit thinking restores "medium".
  await applyModel(fakePi, fakeCtx, neon);
  assert.equal(currentModel.id, "gemini-4-neon");
  assert.equal(currentThinking, "medium");

  // Picker supports mouse wheel, left-click drilldown/select, and right-click back
  const { default: smartModelsExt } = await import(pathToFileURL(path.join(here, "index.ts")).href);
  const { initTheme, theme } = await import(
    pathToFileURL(
      path.join(
        process.env.PI_TEST_HOST ||
          (process.env.APPDATA
            ? path.join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent")
            : path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent")),
        "dist/modes/interactive/theme/theme.js",
      ),
    ).href
  );
  initTheme();
  const cmds = new Map();
  let pickedModel;
  smartModelsExt({
    on() {},
    registerShortcut() {},
    registerCommand(name, def) {
      cmds.set(name, def.handler);
    },
    getThinkingLevel: () => currentThinking,
    setThinkingLevel: (lvl) => {
      currentThinking = lvl;
    },
    setModel: async (m) => {
      pickedModel = m;
      return true;
    },
  });
  let pickerComp;
  const runPicker = cmds.get("models")("", {
    hasUI: true,
    model: neon,
    modelRegistry: {
      getAvailable: () => [hydro, neon],
      getAll: () => [hydro, neon],
      getError: () => undefined,
      refresh: async () => {},
    },
    ui: {
      notify() {},
      custom(factory) {
        return new Promise((resolve) => {
          pickerComp = factory(
            { terminal: { rows: 24, columns: 100 }, requestRender() {} },
            theme,
            { matches: () => false },
            (v) => resolve(v),
          );
        });
      },
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  pickerComp.render(100);
  const wheelRes = pickerComp.handleMouse({
    type: "wheel",
    button: "none",
    x: 40,
    y: 4,
    screenX: 40,
    screenY: 4,
    width: 100,
    height: 12,
    wheelDelta: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(wheelRes?.handled, true);
  // Click source row -> enters source -> right-click goes back -> click source -> click model
  const clickRow3 = () => {
    pickerComp.handleMouse({ type: "press", button: "left", x: 40, y: 3, screenX: 40, screenY: 3, width: 100, height: 12, shift: false, alt: false, ctrl: false });
    pickerComp.handleMouse({ type: "click", button: "left", x: 40, y: 3, screenX: 40, screenY: 3, width: 100, height: 12, shift: false, alt: false, ctrl: false });
  };
  clickRow3();
  pickerComp.render(100);
  const backRes = pickerComp.handleMouse({ type: "click", button: "right", x: 40, y: 3, screenX: 40, screenY: 3, width: 100, height: 12, shift: false, alt: false, ctrl: false });
  assert.equal(backRes?.handled, true);
  pickerComp.render(100);
  clickRow3();
  pickerComp.render(100);
  clickRow3();
  await runPicker;
  assert.ok(pickedModel && pickedModel.provider === "antigravity");
});
