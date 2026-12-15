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
  default: piToolCGuardExtension,
  detectFileEol,
  findNearestGuardConfig,
  hasSkillLoadedInBranch,
  isCSourceFile,
  isMatchingSkillFile,
  resolvePythonRunner,
  resolveSkillPaths,
  runCGuard,
} = await jiti.import(path.join(here, "index.ts"));

function createHarness(options = {}) {
  const handlers = new Map();
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
  };
  piToolCGuardExtension(pi, options);
  return {
    async emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) ?? []) {
        last = await fn(payload, ctx);
      }
      return last;
    },
  };
}

test("helpers classify C files, detect EOL, and find nearest .c-guard.json without crossing .git", (t) => {
  assert.equal(isCSourceFile("src/app.c"), true);
  assert.equal(isCSourceFile("include/app.H"), true);
  assert.equal(isCSourceFile("src/app.cpp"), false);
  assert.equal(isCSourceFile("README.md"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-helpers-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const lfFile = path.join(tmp, "lf.c");
  const crlfFile = path.join(tmp, "crlf.c");
  const mixedFile = path.join(tmp, "mixed.c");
  fs.writeFileSync(lfFile, "int a = 1;\nint b = 2;\n", "utf8");
  fs.writeFileSync(crlfFile, "int a = 1;\r\nint b = 2;\r\n", "utf8");
  fs.writeFileSync(mixedFile, "int a = 1;\r\nint b = 2;\n", "utf8");

  assert.equal(detectFileEol(lfFile), "lf");
  assert.equal(detectFileEol(crlfFile), "crlf");
  assert.equal(detectFileEol(mixedFile), null);
  assert.equal(detectFileEol(path.join(tmp, "missing.c")), null);

  // Repo boundary test: .c-guard.json outside repo/.git must not leak into repo/src/a.c
  fs.writeFileSync(path.join(tmp, ".c-guard.json"), "{}", "utf8");
  const repoDir = path.join(tmp, "repo");
  const srcDir = path.join(repoDir, "src");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  const insideFile = path.join(srcDir, "app.c");
  fs.writeFileSync(insideFile, "", "utf8");

  assert.equal(findNearestGuardConfig(insideFile), null);

  const repoCfg = path.join(repoDir, ".c-guard.json");
  fs.writeFileSync(repoCfg, "{}", "utf8");
  assert.equal(findNearestGuardConfig(insideFile), repoCfg);
});

test("first read of .c/.h appends one-time reminder while preserving structuredContent, and blocks write until skill is loaded", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-flow-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const skillDir = path.join(tmp, "skills", "embedded-c-style");
  const skillFile = path.join(skillDir, "SKILL.md");
  const guardScript = path.join(skillDir, "scripts", "check_c_guard.py");
  fs.mkdirSync(path.dirname(guardScript), { recursive: true });
  fs.writeFileSync(skillFile, "# embedded-c-style\n", "utf8");
  fs.writeFileSync(guardScript, "# stub\n", "utf8");

  const targetC = path.join(tmp, "app.c");
  fs.writeFileSync(targetC, "int main(void)\r\n{\r\n    return 0;\r\n}\r\n", "utf8");

  const guardCalls = [];
  const harness = createHarness({
    resolveSkill: () => ({ skillDir, skillFile, guardScript }),
    runGuard: async (scriptPath, targetAbsPath, opts) => {
      guardCalls.push({ scriptPath, targetAbsPath, opts });
      return { status: "ok", output: "", exitCode: 0 };
    },
  });

  const ctx = { cwd: tmp, sessionManager: { getBranch: () => [] } };
  await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  // Non-C read is untouched.
  const mdRead = await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-md",
      input: { path: "README.md" },
      content: [{ type: "text", text: "# hi" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(mdRead, undefined);

  // Nested codemode read does not get prose reminder appended.
  const nestedCRead = await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "cm-1/0",
      parentToolCallId: "cm-1",
      input: { path: "app.c" },
      content: [{ type: "text", text: "int main(void) {}" }],
      structuredContent: { text: "int main(void) {}" },
      isError: false,
    },
    ctx,
  );
  assert.equal(nestedCRead, undefined);

  // First top-level read of .c appends lightweight reminder and preserves structuredContent.
  const firstRead = await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-1",
      input: { path: "app.c" },
      content: [{ type: "text", text: "int main(void) {}" }],
      structuredContent: { text: "int main(void) {}" },
      isError: false,
    },
    ctx,
  );
  assert.ok(firstRead);
  assert.equal(firstRead.content.length, 2);
  assert.match(firstRead.content[1].text, /\[c-guard\].*SKILL\.md/);
  assert.deepEqual(firstRead.structuredContent, { text: "int main(void) {}" });

  // Second read of .h does NOT repeat the reminder.
  const secondRead = await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-2",
      input: { path: "app.h" },
      content: [{ type: "text", text: "#pragma once" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(secondRead, undefined);

  // Edit of .c before loading skill is blocked.
  const blocked = await harness.emit(
    "tool_call",
    { toolName: "edit", toolCallId: "e-1", input: { path: "app.c" } },
    ctx,
  );
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /SKILL\.md/);

  // Non-C edit is never blocked.
  const nonCAllowed = await harness.emit(
    "tool_call",
    { toolName: "edit", toolCallId: "e-ts", input: { path: "index.ts" } },
    ctx,
  );
  assert.equal(nonCAllowed, undefined);

  // Model reads SKILL.md -> unlocks writes.
  assert.equal(isMatchingSkillFile(`@${skillFile}`, skillFile, tmp), true);
  await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-skill",
      input: { path: skillFile },
      content: [{ type: "text", text: "# embedded-c-style" }],
      isError: false,
    },
    ctx,
  );

  // Edit of .c is now allowed, captures pre-edit CRLF, and invokes guard on tool_result.
  const allowed = await harness.emit(
    "tool_call",
    { toolName: "edit", toolCallId: "e-2", input: { path: "app.c" } },
    ctx,
  );
  assert.equal(allowed, undefined);

  const okRes = await harness.emit(
    "tool_result",
    {
      toolName: "edit",
      toolCallId: "e-2",
      input: { path: "app.c" },
      content: [{ type: "text", text: "Updated app.c" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(okRes, undefined, "clean guard run stays silent");
  assert.equal(guardCalls.length, 1);
  assert.equal(guardCalls[0].opts.expectEol, "crlf");
  assert.equal(guardCalls[0].targetAbsPath, targetC);

  // Compaction resets loaded state -> next edit is blocked again until reloaded.
  await harness.emit("session_compact", { type: "session_compact" }, ctx);
  const blockedAfterCompact = await harness.emit(
    "tool_call",
    { toolName: "write", toolCallId: "w-1", input: { path: "new.h" } },
    ctx,
  );
  assert.equal(blockedAfterCompact?.block, true);

  // /skill:embedded-c-style via before_agent_start also unlocks writes.
  await harness.emit(
    "before_agent_start",
    {
      type: "before_agent_start",
      messageType: "user",
      prompt: `<skill name="embedded-c-style" location="${skillFile}">\nbody\n</skill>\n\nwrite new.h`,
    },
    ctx,
  );
  const unlockedByCommand = await harness.emit(
    "tool_call",
    { toolName: "write", toolCallId: "w-2", input: { path: "new.h" } },
    ctx,
  );
  assert.equal(unlockedByCommand, undefined);
});

test("branch scanning respects compaction boundaries and missing skill degrades to no-op", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-branch-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const skillFile = path.join(tmp, "SKILL.md");
  fs.writeFileSync(skillFile, "# skill\n", "utf8");

  // Read before compaction should NOT count as loaded.
  const entriesCompacted = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: skillFile } }],
      },
    },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", isError: false } },
    { type: "compaction", summary: "compacted" },
  ];
  assert.equal(hasSkillLoadedInBranch(entriesCompacted, skillFile, tmp), false);

  // Read after compaction counts as loaded.
  const entriesActive = [
    ...entriesCompacted,
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: skillFile } }],
      },
    },
    { type: "message", message: { role: "toolResult", toolCallId: "c2", isError: false } },
  ];
  assert.equal(hasSkillLoadedInBranch(entriesActive, skillFile, tmp), true);

  // Errored read does not count.
  const entriesErrored = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c3", name: "read", arguments: { path: skillFile } }],
      },
    },
    { type: "message", message: { role: "toolResult", toolCallId: "c3", isError: true } },
  ];
  assert.equal(hasSkillLoadedInBranch(entriesErrored, skillFile, tmp), false);

  // Missing skill directory -> total no-op (never blocks).
  assert.equal(resolveSkillPaths({}, tmp), null);
  const noopHarness = createHarness({ resolveSkill: () => null });
  const editRes = await noopHarness.emit(
    "tool_call",
    { toolName: "edit", toolCallId: "e-noop", input: { path: "app.c" } },
    { cwd: tmp },
  );
  assert.equal(editRes, undefined);
});

test("post-write hook surfaces real check_c_guard.py [ERROR] as tool error and passes once fixed", async (t) => {
  const installedSkill = resolveSkillPaths();
  const py = await resolvePythonRunner();
  if (!installedSkill?.guardScript || !py) {
    t.skip("embedded-c-style check_c_guard.py or Python 3 not available in this environment");
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-real-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const filePath = path.join(tmp, "sample.c");
  // Start with valid CRLF file.
  const cleanCode = [
    "static int _sample_value(int signal)",
    "{",
    "    if (signal > 0)",
    "    {",
    "        return signal;",
    "    }",
    "    return 0;",
    "}",
    "",
  ].join("\r\n");
  fs.writeFileSync(filePath, cleanCode, "utf8");

  const harness = createHarness({ resolveSkill: () => installedSkill });
  const ctx = { cwd: tmp, sessionManager: { getBranch: () => [] } };
  await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  // Load skill.
  await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-skill",
      input: { path: installedSkill.skillFile },
      content: [{ type: "text", text: "skill" }],
      isError: false,
    },
    ctx,
  );

  // Snapshot pre-edit CRLF via tool_call.
  assert.equal(
    await harness.emit(
      "tool_call",
      { toolName: "edit", toolCallId: "e-bad", input: { path: filePath } },
      ctx,
    ),
    undefined,
  );

  // Simulate bad edit: wrong brace placement + forbidden abbr `sig` + LF drift.
  fs.writeFileSync(filePath, "static int bad_fn(int sig) {\n    return sig;\n}\n", "utf8");
  const badResult = await harness.emit(
    "tool_result",
    {
      toolName: "edit",
      toolCallId: "e-bad",
      input: { path: filePath },
      content: [{ type: "text", text: "Edited sample.c" }],
      isError: false,
    },
    ctx,
  );
  assert.ok(badResult);
  assert.equal(badResult.isError, true);
  assert.match(badResult.content[1].text, /\[ERROR\]/);
  assert.match(badResult.content[1].text, /EOL_MISMATCH|FORBIDDEN_ABBR|BRACE_SAME_LINE/);

  // Direct runCGuard on clean file passes with exitCode 0.
  fs.writeFileSync(filePath, cleanCode, "utf8");
  const cleanRun = await runCGuard(installedSkill.guardScript, filePath, { expectEol: "crlf", cwd: tmp });
  assert.equal(cleanRun.status, "ok");
  assert.equal(cleanRun.exitCode, 0);
});
