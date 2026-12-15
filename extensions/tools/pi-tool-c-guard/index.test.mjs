import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  filterGuardResultByChangedLines,
  findNearestGuardConfig,
  getGitChangedLinesSinceHead,
  hasSkillLoadedInBranch,
  isCSourceFile,
  isMatchingSkillFile,
  isTempPath,
  parseUnifiedDiffChangedLines,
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
    isTempFile: () => false,
    getChangedLines: async () => null,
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

  const harness = createHarness({
    resolveSkill: () => installedSkill,
    isTempFile: () => false,
    getChangedLines: async () => null,
  });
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

test("skips system temp directories so offline test harnesses and hal_* stubs are never blocked", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-temp-skip-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stubHeader = path.join(tmp, "ds2_ota_test", "stubs", "hal_system.h");
  assert.equal(isTempPath(stubHeader), true);

  // Sibling directory sharing a prefix (e.g. Temp2) must NOT match Temp.
  const nonTempBase = path.resolve(repoRoot, "__not_a_temp_dir__");
  const fakeTempRoot = path.join(nonTempBase, "Temp");
  assert.equal(
    isTempPath(path.join(fakeTempRoot, "sub", "hal_stub.h"), { TEMP: fakeTempRoot, TMP: "", TMPDIR: "" }),
    true,
  );
  assert.equal(
    isTempPath(path.join(nonTempBase, "Temp2", "app.c"), { TEMP: fakeTempRoot, TMP: "", TMPDIR: "" }),
    false,
  );

  const skillDir = path.join(tmp, "skills", "embedded-c-style");
  const skillFile = path.join(skillDir, "SKILL.md");
  const guardScript = path.join(skillDir, "scripts", "check_c_guard.py");
  fs.mkdirSync(path.dirname(guardScript), { recursive: true });
  fs.writeFileSync(skillFile, "# skill\n", "utf8");
  fs.writeFileSync(guardScript, "# stub\n", "utf8");

  let guardRuns = 0;
  // Uses default isTempPath (no override): files under os.tmpdir() must be skipped end-to-end.
  const harness = createHarness({
    resolveSkill: () => ({ skillDir, skillFile, guardScript }),
    runGuard: async () => {
      guardRuns++;
      return { status: "error", output: "[ERROR] PROTECTED_PATH | x | blocked", exitCode: 1 };
    },
  });
  const ctx = { cwd: tmp, sessionManager: { getBranch: () => [] } };
  await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  // Reading a temp .h does not emit reminder.
  const readRes = await harness.emit(
    "tool_result",
    {
      toolName: "read",
      toolCallId: "r-tmp",
      input: { path: stubHeader },
      content: [{ type: "text", text: "int x;" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(readRes, undefined);

  // Writing a temp hal_*.h is not blocked even before SKILL.md is loaded, and never triggers guard.
  const writeBlock = await harness.emit(
    "tool_call",
    { toolName: "write", toolCallId: "w-tmp", input: { path: stubHeader } },
    ctx,
  );
  assert.equal(writeBlock, undefined);

  const writeRes = await harness.emit(
    "tool_result",
    {
      toolName: "write",
      toolCallId: "w-tmp",
      input: { path: stubHeader },
      content: [{ type: "text", text: "Wrote hal_system.h" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(writeRes, undefined);
  assert.equal(guardRuns, 0);
});

test("parseUnifiedDiffChangedLines and filterGuardResultByChangedLines filter legacy lines while keeping file-level rules", () => {
  const diff = [
    "diff --git a/app/flash_if.c b/app/flash_if.c",
    "@@ -10,0 +11,3 @@",
    "+line11",
    "+line12",
    "+line13",
    "@@ -50,2 +53,0 @@",
    "-removed1",
    "-removed2",
    "@@ -80 +81 @@",
    "-old",
    "+new",
  ].join("\n");
  const changed = parseUnifiedDiffChangedLines(diff);
  assert.deepEqual([...changed], [11, 12, 13, 81]);

  const legacyOnly = {
    status: "error",
    exitCode: 1,
    output: [
      "[ERROR] DECORATIVE_DIVIDER | C:\\repo\\flash_if.c:219 | 禁用分隔条",
      "[ERROR] MISSING_BRACE | C:\\repo\\flash_if.c:133 | 单句 if 必须保留大括号",
      "",
      "巡检完成：检查文件 1 个 | ERROR: 2 | WARN: 0",
    ].join("\n"),
  };
  assert.deepEqual(filterGuardResultByChangedLines(legacyOnly, changed), {
    status: "ok",
    output: "",
    exitCode: 0,
  });

  // File-level rules (line === 0, no :line suffix) and touched lines are preserved.
  const mixed = {
    status: "error",
    exitCode: 1,
    output: [
      "[ERROR] EOL_MISMATCH | C:\\repo\\flash_if.c | 期望保持 CRLF",
      "[ERROR] FORBIDDEN_ABBR | C:\\repo\\flash_if.c:12 | 禁用缩写 sig",
      "[ERROR] MISSING_BRACE | C:\\repo\\flash_if.c:133 | 单句 if 必须保留大括号",
      "",
      "巡检完成：检查文件 1 个 | ERROR: 3 | WARN: 0",
    ].join("\n"),
  };
  const filtered = filterGuardResultByChangedLines(mixed, changed);
  assert.equal(filtered.status, "error");
  assert.match(filtered.output, /EOL_MISMATCH/);
  assert.match(filtered.output, /FORBIDDEN_ABBR.*:12/);
  assert.doesNotMatch(filtered.output, /MISSING_BRACE.*:133/);
  assert.match(filtered.output, /ERROR: 2 \| WARN: 0（已忽略 1 条老文件未改动行历史问题）/);

  // Unstructured output (e.g. crash traceback) is preserved verbatim.
  const crash = { status: "error", exitCode: 1, output: "Traceback (most recent call last):\nSyntaxError" };
  assert.deepEqual(filterGuardResultByChangedLines(crash, changed), crash);
});

test("legacy git-tracked file checks only changed lines while brand-new files enforce full-file guard", async (t) => {
  const installedSkill = resolveSkillPaths();
  const py = await resolvePythonRunner();
  if (!installedSkill?.guardScript || !py) {
    t.skip("embedded-c-style check_c_guard.py or Python 3 not available in this environment");
    return;
  }

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-c-guard-git-"));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });

  // Commit a legacy C file containing pre-existing style violations.
  const legacyFile = path.join(repoDir, "legacy.c");
  const legacyContent = [
    "// ---------------- old divider ----------------",
    "static int old_helper(int x) {",
    "    if (x > 0) return x;",
    "    return 0;",
    "}",
    "",
    "int legacy_entry(int value)",
    "{",
    "    return old_helper(value);",
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(legacyFile, legacyContent, "utf8");
  execFileSync("git", ["add", "legacy.c"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init legacy"], { cwd: repoDir, stdio: "ignore" });

  const harness = createHarness({
    resolveSkill: () => installedSkill,
    isTempFile: () => false,
  });
  const ctx = { cwd: repoDir, sessionManager: { getBranch: () => [] } };
  await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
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

  // Case A: Small clean bugfix on legacy file -> legacy violations on untouched lines do NOT fail edit.
  assert.equal(
    await harness.emit(
      "tool_call",
      { toolName: "edit", toolCallId: "e-clean", input: { path: legacyFile } },
      ctx,
    ),
    undefined,
  );
  const cleanFixed = legacyContent.replace(
    "    return old_helper(value);",
    "    if (value < 0)\n    {\n        return 0;\n    }\n    return old_helper(value);",
  );
  fs.writeFileSync(legacyFile, cleanFixed, "utf8");
  const cleanEditRes = await harness.emit(
    "tool_result",
    {
      toolName: "edit",
      toolCallId: "e-clean",
      input: { path: legacyFile },
      content: [{ type: "text", text: "Edited legacy.c" }],
      isError: false,
    },
    ctx,
  );
  assert.equal(cleanEditRes, undefined, "untouched legacy style debt should not fail a clean surgical edit");

  // Case B: Introducing a new violation on a changed line in legacy.c IS caught, without legacy noise.
  assert.equal(
    await harness.emit(
      "tool_call",
      { toolName: "edit", toolCallId: "e-new-bad", input: { path: legacyFile } },
      ctx,
    ),
    undefined,
  );
  const badFixed = legacyContent.replace(
    "    return old_helper(value);",
    "    int sig = value;\n    return old_helper(sig);",
  );
  fs.writeFileSync(legacyFile, badFixed, "utf8");
  const badEditRes = await harness.emit(
    "tool_result",
    {
      toolName: "edit",
      toolCallId: "e-new-bad",
      input: { path: legacyFile },
      content: [{ type: "text", text: "Edited legacy.c" }],
      isError: false,
    },
    ctx,
  );
  assert.ok(badEditRes);
  assert.equal(badEditRes.isError, true);
  assert.match(badEditRes.content[1].text, /FORBIDDEN_ABBR/);
  assert.doesNotMatch(badEditRes.content[1].text, /DECORATIVE_DIVIDER/);
  assert.match(badEditRes.content[1].text, /已忽略 \d+ 条老文件未改动行历史问题/);

  // Case C: Brand-new untracked file (not in HEAD) still receives full-file strict checking.
  const brandNewFile = path.join(repoDir, "brand_new.c");
  assert.equal(await getGitChangedLinesSinceHead(brandNewFile), null);
  assert.equal(
    await harness.emit(
      "tool_call",
      { toolName: "write", toolCallId: "w-new", input: { path: brandNewFile } },
      ctx,
    ),
    undefined,
  );
  fs.writeFileSync(brandNewFile, "static int bad_new(void) {\n    return 1;\n}\n", "utf8");
  const newFileRes = await harness.emit(
    "tool_result",
    {
      toolName: "write",
      toolCallId: "w-new",
      input: { path: brandNewFile },
      content: [{ type: "text", text: "Wrote brand_new.c" }],
      isError: false,
    },
    ctx,
  );
  assert.ok(newFileRes);
  assert.equal(newFileRes.isError, true);
  assert.match(newFileRes.content[1].text, /STATIC_PREFIX|BRACE_NEWLINE/);
});
