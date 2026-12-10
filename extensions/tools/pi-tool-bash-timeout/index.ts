/**
 * Non-interactive runs cannot be interrupted: nobody presses Esc in
 * `pi -p`/`--mode json` or in a subagent/workflow child session, so an
 * unbounded bash or powershell command can hang until the outer deadline
 * kills everything. Give both shell tools a bounded default there.
 * Interactive (tui) and rpc sessions keep Pi's native behavior — no default
 * timeout.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
export const SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);

export function formatShellTimeoutNote(
  toolName: "bash" | "powershell",
  timeoutSeconds = DEFAULT_BASH_TIMEOUT_SECONDS,
): string {
  const backgroundHint =
    toolName === "powershell"
      ? "start long-running services in the background with Start-Process"
      : "start long-running services in the background with nohup … &";
  return `OpenPI applied its default ${timeoutSeconds}-second limit because this non-interactive run called ${toolName} without a timeout. If the command legitimately needs longer, run it again with a larger timeout (in seconds); ${backgroundHint}.`;
}

export const BASH_TIMEOUT_NOTE = formatShellTimeoutNote(
  "bash",
  DEFAULT_BASH_TIMEOUT_SECONDS,
);

export default function (pi: ExtensionAPI) {
  const injected = new Map<string, "bash" | "powershell">();

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    if (ctx.mode !== "print" && ctx.mode !== "json") return;
    if (event.input.timeout !== undefined) return;
    event.input.timeout = DEFAULT_BASH_TIMEOUT_SECONDS;
    injected.set(event.toolCallId, event.toolName);
  });

  pi.on("tool_result", (event) => {
    const toolName = injected.get(event.toolCallId);
    if (!toolName) return;
    injected.delete(event.toolCallId);
    const timedOut =
      event.isError &&
      event.content.some(
        (part) =>
          part.type === "text" &&
          part.text.includes(
            `Command timed out after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds`,
          ),
      );
    if (!timedOut) return;
    return {
      content: [
        ...event.content,
        {
          type: "text" as const,
          text: formatShellTimeoutNote(toolName, DEFAULT_BASH_TIMEOUT_SECONDS),
        },
      ],
    };
  });
}
