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
  default: shellTimeoutExtension,
  DEFAULT_BASH_TIMEOUT_SECONDS,
  BASH_TIMEOUT_NOTE,
  SHELL_TOOL_NAMES,
  formatShellTimeoutNote,
} = await jiti.import(path.join(here, "index.ts"));

function createHarness() {
  const handlers = new Map();
  shellTimeoutExtension({
    on(event, fn) {
      handlers.set(event, fn);
    },
  });
  return {
    toolCall(event, ctx) {
      return handlers.get("tool_call")(event, ctx);
    },
    toolResult(event, ctx) {
      return handlers.get("tool_result")(event, ctx);
    },
  };
}

test("injects 120s timeout for bash and powershell in print/json modes and appends tool-specific notes", () => {
  assert.equal(DEFAULT_BASH_TIMEOUT_SECONDS, 120);
  assert.deepEqual([...SHELL_TOOL_NAMES], ["bash", "powershell"]);
  assert.equal(BASH_TIMEOUT_NOTE, formatShellTimeoutNote("bash", 120));

  const harness = createHarness();

  // bash in print mode
  const bashCall = { toolName: "bash", toolCallId: "call-bash-1", input: { command: "sleep 300" } };
  harness.toolCall(bashCall, { mode: "print" });
  assert.equal(bashCall.input.timeout, 120);

  const bashTimedOut = harness.toolResult({
    toolCallId: "call-bash-1",
    isError: true,
    content: [{ type: "text", text: "Command timed out after 120 seconds" }],
  });
  assert.ok(bashTimedOut);
  assert.equal(bashTimedOut.content.length, 2);
  assert.match(bashTimedOut.content[1].text, /called bash without a timeout/);
  assert.match(bashTimedOut.content[1].text, /nohup/);

  // powershell in json mode
  const psCall = {
    toolName: "powershell",
    toolCallId: "call-ps-1",
    input: { command: "Start-Sleep 300" },
  };
  harness.toolCall(psCall, { mode: "json" });
  assert.equal(psCall.input.timeout, 120);

  const psTimedOut = harness.toolResult({
    toolCallId: "call-ps-1",
    isError: true,
    content: [{ type: "text", text: "Command timed out after 120 seconds" }],
  });
  assert.ok(psTimedOut);
  assert.equal(psTimedOut.content.length, 2);
  assert.match(psTimedOut.content[1].text, /called powershell without a timeout/);
  assert.match(psTimedOut.content[1].text, /Start-Process/);
});

test("leaves tui/rpc modes, explicit timeouts, non-shell tools, and non-timeout errors untouched", () => {
  const harness = createHarness();

  // Interactive tui & rpc keep Pi native no-timeout behavior
  const tuiPs = { toolName: "powershell", toolCallId: "tui-1", input: { command: "Get-Date" } };
  harness.toolCall(tuiPs, { mode: "tui" });
  assert.equal(tuiPs.input.timeout, undefined);

  const rpcBash = { toolName: "bash", toolCallId: "rpc-1", input: { command: "ls" } };
  harness.toolCall(rpcBash, { mode: "rpc" });
  assert.equal(rpcBash.input.timeout, undefined);

  // Explicit timeout is never overwritten
  const explicitPs = {
    toolName: "powershell",
    toolCallId: "exp-1",
    input: { command: "Get-Date", timeout: 300 },
  };
  harness.toolCall(explicitPs, { mode: "print" });
  assert.equal(explicitPs.input.timeout, 300);
  assert.equal(
    harness.toolResult({
      toolCallId: "exp-1",
      isError: true,
      content: [{ type: "text", text: "Command timed out after 120 seconds" }],
    }),
    undefined,
  );

  // Non-shell tool ignored
  const readCall = { toolName: "read", toolCallId: "read-1", input: { path: "a.txt" } };
  harness.toolCall(readCall, { mode: "print" });
  assert.equal(readCall.input.timeout, undefined);

  // Non-timeout error on injected powershell call gets no extra note
  const psFail = { toolName: "powershell", toolCallId: "ps-fail-1", input: { command: "exit 1" } };
  harness.toolCall(psFail, { mode: "print" });
  assert.equal(psFail.input.timeout, 120);
  assert.equal(
    harness.toolResult({
      toolCallId: "ps-fail-1",
      isError: true,
      content: [{ type: "text", text: "Command exited with code 1" }],
    }),
    undefined,
  );
});
