import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

const hostRoot =
  process.env.PI_TEST_HOST ||
  (process.env.APPDATA
    ? path.join(process.env.APPDATA, "npm/node_modules/@earendil-works/pi-coding-agent")
    : path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent"));
const hostRequire = createRequire(path.join(hostRoot, "package.json"));
const tuiPath = hostRequire.resolve("@earendil-works/pi-tui");

const { createJiti } = await import(
  pathToFileURL(path.join(hostRoot, "dist/core/extensions/jiti-loader.js")).href
);
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": path.join(hostRoot, "dist/index.js"),
    "@earendil-works/pi-tui": tuiPath,
  },
});

const {
  default: imagePaste,
  STALE_CLIPBOARD_MAX_AGE_MS,
  cleanupStaleClipboardImages,
  inlineClipboardImages,
} = await jiti.import(path.join(here, "index.ts"));

// Minimal valid image headers for PNG and JPEG magic-byte verification.
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function makeTempClipboardFile(t, ext, bytes) {
  const filePath = path.join(
    os.tmpdir(),
    `pi-clipboard-${crypto.randomUUID()}.${ext}`,
  );
  fs.writeFileSync(filePath, bytes);
  t.after(() => fs.rmSync(filePath, { force: true }));
  return filePath;
}

test("inlineClipboardImages converts valid clipboard paths to ImageContent and deduplicates repeats", (t) => {
  const pngPath = makeTempClipboardFile(t, "png", PNG_BYTES);
  const jpgPath = makeTempClipboardFile(t, "jpg", JPEG_BYTES);

  // Adjacent and repeated paths plus surrounding Chinese prompt text.
  const result = inlineClipboardImages(
    `${pngPath}${jpgPath} 对比一下，再看下第一张 ${pngPath}`,
  );
  assert.ok(result);
  assert.equal(result.text, "[Image #1][Image #2] 对比一下，再看下第一张 [Image #1]");
  assert.equal(result.images.length, 2);
  assert.deepEqual(result.images[0], {
    type: "image",
    mimeType: "image/png",
    data: PNG_BYTES.toString("base64"),
  });
  assert.deepEqual(result.images[1], {
    type: "image",
    mimeType: "image/jpeg",
    data: JPEG_BYTES.toString("base64"),
  });

  // Image-only submission stays non-empty for TUI user card & session preview.
  const imageOnly = inlineClipboardImages(pngPath);
  assert.ok(imageOnly);
  assert.equal(imageOnly.text, "[Image #1]");
  assert.equal(imageOnly.images.length, 1);

  // Appends after pre-existing images with continuous numbering.
  const existing = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const merged = inlineClipboardImages(`新图 ${jpgPath}`, existing);
  assert.ok(merged);
  assert.equal(merged.text, "新图 [Image #2]");
  assert.equal(merged.images.length, 2);
  assert.deepEqual(merged.images[0], existing[0]);
  assert.equal(merged.images[1].mimeType, "image/jpeg");
});

test("inlineClipboardImages preserves code spans, Markdown links, non-temp files, missing and corrupt files", (t) => {
  const validPng = makeTempClipboardFile(t, "png", PNG_BYTES);
  const corruptPng = makeTempClipboardFile(t, "png", Buffer.from("not-a-png"));
  const missingPng = path.join(
    os.tmpdir(),
    `pi-clipboard-${crypto.randomUUID()}.png`,
  );

  // Outside temp directory with clipboard-like basename must not be touched.
  const nonTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-non-temp-"));
  t.after(() => fs.rmSync(nonTempDir, { recursive: true, force: true }));
  const nonTempPng = path.join(
    nonTempDir,
    `pi-clipboard-${crypto.randomUUID()}.png`,
  );
  fs.writeFileSync(nonTempPng, PNG_BYTES);

  // All protected or invalid cases alone yield undefined (continue).
  assert.equal(
    inlineClipboardImages(
      `\`${validPng}\` [link](${validPng}) ${corruptPng} ${missingPng} ${nonTempPng}`,
    ),
    undefined,
  );
  assert.equal(
    inlineClipboardImages(`\`\`\`\n${validPng}\n\`\`\``),
    undefined,
  );

  // Mixed input: only the real unquoted clipboard path is inlined.
  const mixed = inlineClipboardImages(
    `引用 \`${validPng}\` 但分析 ${validPng} 和坏图 ${corruptPng}`,
  );
  assert.ok(mixed);
  assert.equal(
    mixed.text,
    `引用 \`${validPng}\` 但分析 [Image #1] 和坏图 ${corruptPng}`,
  );
  assert.equal(mixed.images.length, 1);
});

test("imagePaste input handler transforms only for vision-capable models and falls back otherwise", (t) => {
  const pngPath = makeTempClipboardFile(t, "png", PNG_BYTES);
  const handlers = new Map();
  const pi = {
    registerMarkdownTransformer() {},
    on(event, fn) {
      handlers.set(event, fn);
    },
  };
  imagePaste(pi);

  const onInput = handlers.get("input");
  assert.equal(typeof onInput, "function");

  // Vision-capable model -> inline directly as ImageContent.
  const transformed = onInput(
    { type: "input", text: `${pngPath} 解释一下`, source: "interactive" },
    { model: { provider: "magpie", id: "agy-cli/gemini-4-neon", input: ["text", "image"] } },
  );
  assert.equal(transformed.action, "transform");
  assert.equal(transformed.text, "[Image #1] 解释一下");
  assert.equal(transformed.images.length, 1);
  assert.equal(transformed.images[0].mimeType, "image/png");

  // Text-only model -> keep original path so model can fall back or report cleanly.
  const textOnly = onInput(
    { type: "input", text: `${pngPath} 解释一下`, source: "interactive" },
    { model: { provider: "local", id: "text-only", input: ["text"] } },
  );
  assert.deepEqual(textOnly, { action: "continue" });

  // No model selected -> continue untouched.
  const noModel = onInput(
    { type: "input", text: `${pngPath} 解释一下`, source: "interactive" },
    { model: undefined },
  );
  assert.deepEqual(noModel, { action: "continue" });
});

test("cleanupStaleClipboardImages removes only expired pi-clipboard files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-clip-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const stalePath = path.join(dir, `pi-clipboard-${crypto.randomUUID()}.png`);
  const freshPath = path.join(dir, `pi-clipboard-${crypto.randomUUID()}.png`);
  const otherOldPath = path.join(dir, "other-screenshot.png");
  const clipboardSubdir = path.join(
    dir,
    `pi-clipboard-${crypto.randomUUID()}.png`,
  );

  fs.writeFileSync(stalePath, PNG_BYTES);
  fs.writeFileSync(freshPath, PNG_BYTES);
  fs.writeFileSync(otherOldPath, PNG_BYTES);
  fs.mkdirSync(clipboardSubdir);

  const oldDate = new Date(now - STALE_CLIPBOARD_MAX_AGE_MS - 60_000);
  const freshDate = new Date(now - 60_000);
  fs.utimesSync(stalePath, oldDate, oldDate);
  fs.utimesSync(otherOldPath, oldDate, oldDate);
  fs.utimesSync(clipboardSubdir, oldDate, oldDate);
  fs.utimesSync(freshPath, freshDate, freshDate);

  const removed = cleanupStaleClipboardImages(dir, STALE_CLIPBOARD_MAX_AGE_MS, now);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(stalePath), false);
  assert.equal(fs.existsSync(freshPath), true);
  assert.equal(fs.existsSync(otherOldPath), true);
  assert.equal(fs.existsSync(clipboardSubdir), true);
});
