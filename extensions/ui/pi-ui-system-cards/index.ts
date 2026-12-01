/**
 * Translucent 1px rounded cards for Pi's remaining solid-background (`customMessageBg`)
 * system message components:
 * - `CompactionSummaryMessageComponent`
 * - `BranchSummaryMessageComponent`
 * - `SkillInvocationMessageComponent`
 * - `CustomMessageComponent` (default box only; extension custom renderers pass through)
 *
 * Zero solid background fills so Windows Terminal acrylic blur shows through seamlessly
 * across the entire chat transcript, with clean click-to-expand and shutdown restore.
 */

import {
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  type ExtensionAPI,
  SkillInvocationMessageComponent,
  type Theme,
  keyText,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  Text,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

const PATCH_KEY = Symbol.for("rhine.pi-ui-system-cards");
const SGR_RESET = "\x1b[0m";
const OSC8_CLOSE = "\x1b]8;;\x07";

interface SavedProtoPatch {
  proto: Record<string | symbol, unknown>;
  renderDesc: PropertyDescriptor | undefined;
  handleMouseDesc?: PropertyDescriptor | undefined;
  patchedHandleMouse: boolean;
}

interface InstalledState {
  patches: SavedProtoPatch[];
}

function hasUnclosedOsc8(text: string): boolean {
  const re = /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  let open = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    open = match[1]!.length > 0;
  }
  return open;
}

function stripAnsiForCheck(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function trimOuterBlankLines(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && stripAnsiForCheck(lines[start]!).trim().length === 0) start++;
  while (end > start && stripAnsiForCheck(lines[end - 1]!).trim().length === 0) end--;
  return lines.slice(start, end);
}

function frameCard(params: {
  width: number;
  outputPad: number;
  borderToken: "border" | "borderMuted" | "borderAccent";
  badge: string;
  meta?: string;
  bodyLines: readonly string[];
  theme: Theme;
}): string[] {
  const { width, outputPad, borderToken, badge, meta, bodyLines, theme } = params;
  const pad = Math.max(0, outputPad);
  const padStr = " ".repeat(pad);
  const boxWidth = width - pad * 2;
  const innerWidth = boxWidth - 2;
  const contentWidth = innerWidth - 2;

  const b = (s: string) => theme.fg(borderToken, s);
  const side = b("│");

  const metaPart = meta ? ` ${meta} ` : "";
  const rightSuffix = metaPart ? `${theme.fg("dim", metaPart)}${b("─")}` : "";
  const rightSuffixWidth = metaPart ? visibleWidth(metaPart) + 1 : 0;

  const badgePart = ` ${badge} `;
  const maxBadge = Math.max(4, innerWidth - rightSuffixWidth - 2);
  const clippedBadge =
    visibleWidth(badgePart) > maxBadge ? truncateToWidth(badgePart, maxBadge, "…") : badgePart;
  const fillCount = Math.max(1, innerWidth - visibleWidth(clippedBadge) - rightSuffixWidth - 1);
  const topLine = `${padStr}${b("╭─")}${clippedBadge}${b("─".repeat(fillCount))}${rightSuffix}${b("╮")}`;

  const rows = bodyLines.length > 0 ? bodyLines : [""];
  const framedBody = rows.map((line) => {
    const fitted = visibleWidth(line) > contentWidth ? truncateToWidth(line, contentWidth, "…") : line;
    const closeSeq = hasUnclosedOsc8(fitted) ? `${OSC8_CLOSE}${SGR_RESET}` : SGR_RESET;
    const w = visibleWidth(fitted);
    const trailing = w < contentWidth ? " ".repeat(contentWidth - w) : "";
    return `${padStr}${side} ${fitted}${closeSeq}${trailing} ${side}`;
  });

  const bottomLine = `${padStr}${b(`╰${"─".repeat(innerWidth)}╯`)}`;
  return [topLine, ...framedBody, bottomLine].map((line) =>
    visibleWidth(line) > width ? truncateToWidth(line, Math.max(1, width), "") : line,
  );
}

function findFirstMarkdownChild(node: unknown): Markdown | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (node instanceof Markdown) return node;
  const obj = node as { child?: unknown; children?: unknown[] };
  if (obj.child) {
    const hit = findFirstMarkdownChild(obj.child);
    if (hit) return hit;
  }
  if (Array.isArray(obj.children)) {
    for (const c of obj.children) {
      const hit = findFirstMarkdownChild(c);
      if (hit) return hit;
    }
  }
  return undefined;
}

function expandKeyLabel(): string {
  try {
    return keyText("app.tools.expand") || "Ctrl+O";
  } catch {
    return "Ctrl+O";
  }
}

function renderMarkdownBody(
  owner: unknown,
  fallbackText: string,
  contentWidth: number,
  theme: Theme,
): string[] {
  const md = findFirstMarkdownChild(owner);
  if (md) {
    const rendered = trimOuterBlankLines(md.render(contentWidth));
    if (rendered.length > 0) return rendered;
  }
  const clean = fallbackText.trim();
  if (!clean) return [];
  return trimOuterBlankLines(new Text(theme.fg("customMessageText", clean), 0, 0).render(contentWidth));
}

function getBoxOutputPad(instance: unknown): number {
  const obj = instance as { paddingX?: number; outputPad?: number };
  if (typeof obj.outputPad === "number") return obj.outputPad;
  if (typeof obj.paddingX === "number") return obj.paddingX;
  return 1;
}

function saveAndPatchRender(
  ctor: { prototype: object },
  renderFn: (this: object, width: number, originalRender: ((width: number) => string[]) | undefined) => string[],
  clickToToggleExpanded: boolean,
): SavedProtoPatch {
  const proto = ctor.prototype as Record<string | symbol, unknown>;
  const renderDesc = Object.getOwnPropertyDescriptor(proto, "render");
  const originalRender =
    typeof renderDesc?.value === "function" ? (renderDesc.value as (width: number) => string[]) : undefined;
  const parentProto = Object.getPrototypeOf(proto) as { render?: (width: number) => string[] } | null;
  const resolvedOrig = originalRender ?? parentProto?.render;

  Object.defineProperty(proto, "render", {
    configurable: true,
    writable: true,
    value: function (this: object, width: number) {
      return renderFn.call(this, width, resolvedOrig);
    },
  });

  let handleMouseDesc: PropertyDescriptor | undefined;
  if (clickToToggleExpanded) {
    handleMouseDesc = Object.getOwnPropertyDescriptor(proto, "handleMouse");
    const origHandleMouse =
      typeof handleMouseDesc?.value === "function"
        ? (handleMouseDesc.value as (event: TuiMouseEvent) => TuiMouseEventResult | undefined)
        : undefined;
    Object.defineProperty(proto, "handleMouse", {
      configurable: true,
      writable: true,
      value: function (this: { expanded?: boolean; setExpanded?: (v: boolean) => void }, event: TuiMouseEvent) {
        if (event.type === "click" && event.button === "left" && typeof this.setExpanded === "function") {
          this.setExpanded(!this.expanded);
          return { handled: true };
        }
        return origHandleMouse ? origHandleMouse.call(this, event) : undefined;
      },
    });
  }

  return { proto, renderDesc, handleMouseDesc, patchedHandleMouse: clickToToggleExpanded };
}

function restorePatch(patch: SavedProtoPatch): void {
  if (patch.renderDesc) {
    Object.defineProperty(patch.proto, "render", patch.renderDesc);
  } else {
    delete patch.proto.render;
  }
  if (patch.patchedHandleMouse) {
    if (patch.handleMouseDesc) {
      Object.defineProperty(patch.proto, "handleMouse", patch.handleMouseDesc);
    } else {
      delete patch.proto.handleMouse;
    }
  }
}

export function installSystemCards(getTheme: () => Theme | undefined): void {
  const registry = globalThis as Record<string | symbol, unknown>;
  if (registry[PATCH_KEY]) {
    uninstallSystemCards();
  }

  const patches: SavedProtoPatch[] = [];

  // 1. CompactionSummaryMessageComponent
  patches.push(
    saveAndPatchRender(
      CompactionSummaryMessageComponent,
      function (width, orig) {
        const fallback = () => (orig ? orig.call(this, width) : []);
        const theme = getTheme();
        const pad = getBoxOutputPad(this);
        const contentWidth = width - pad * 2 - 4;
        if (!theme || width < 24 || contentWidth < 10) return fallback();

        try {
          const self = this as {
            expanded?: boolean;
            message?: { tokensBefore?: number; summary?: string };
          };
          const expanded = Boolean(self.expanded);
          const tokens =
            typeof self.message?.tokensBefore === "number"
              ? `${self.message.tokensBefore.toLocaleString()} tokens`
              : "";
          const key = expandKeyLabel();
          const hint = `${key} ${expanded ? "收起" : "展开"}`;
          const meta = expanded ? [tokens, hint].filter(Boolean).join(" · ") : hint;
          const badge = `${theme.fg("muted", "┄")} ${theme.fg("customMessageLabel", theme.bold("上下文压缩"))}`;
          const collapsedLine = tokens
            ? theme.fg("customMessageText", `已压缩 ${tokens} 上下文`) +
              theme.fg("dim", `（点击或按 ${key} 查看摘要）`)
            : theme.fg("muted", `较早对话已压缩为摘要（点击或按 ${key} 查看详情）`);
          const bodyLines = expanded
            ? renderMarkdownBody(this, self.message?.summary ?? "", contentWidth, theme)
            : [collapsedLine];
          return frameCard({
            width,
            outputPad: pad,
            borderToken: "borderMuted",
            badge,
            meta,
            bodyLines,
            theme,
          });
        } catch {
          return fallback();
        }
      },
      true,
    ),
  );

  // 2. BranchSummaryMessageComponent
  patches.push(
    saveAndPatchRender(
      BranchSummaryMessageComponent,
      function (width, orig) {
        const fallback = () => (orig ? orig.call(this, width) : []);
        const theme = getTheme();
        const pad = getBoxOutputPad(this);
        const contentWidth = width - pad * 2 - 4;
        if (!theme || width < 24 || contentWidth < 10) return fallback();

        try {
          const self = this as {
            expanded?: boolean;
            message?: { summary?: string };
          };
          const expanded = Boolean(self.expanded);
          const meta = `${expandKeyLabel()} ${expanded ? "收起" : "展开"}`;
          const badge = `${theme.fg("accent", "⎇")} ${theme.fg("customMessageLabel", theme.bold("分支摘要"))}`;
          const bodyLines = expanded
            ? renderMarkdownBody(this, self.message?.summary ?? "", contentWidth, theme)
            : [theme.fg("muted", "会话分支切换摘要（点击卡片或按快捷键查看详情）")];
          return frameCard({
            width,
            outputPad: pad,
            borderToken: "borderMuted",
            badge,
            meta,
            bodyLines,
            theme,
          });
        } catch {
          return fallback();
        }
      },
      true,
    ),
  );

  // 3. SkillInvocationMessageComponent
  patches.push(
    saveAndPatchRender(
      SkillInvocationMessageComponent,
      function (width, orig) {
        const fallback = () => (orig ? orig.call(this, width) : []);
        const theme = getTheme();
        const pad = getBoxOutputPad(this);
        const contentWidth = width - pad * 2 - 4;
        if (!theme || width < 24 || contentWidth < 10) return fallback();

        try {
          const self = this as {
            expanded?: boolean;
            skillBlock?: { name?: string; content?: string };
          };
          const expanded = Boolean(self.expanded);
          const skillName = self.skillBlock?.name?.trim() || "skill";
          const meta = `${expandKeyLabel()} ${expanded ? "收起" : "展开"}`;
          const badge = `${theme.fg("accent", "✦")} ${theme.fg("customMessageLabel", theme.bold(`技能 · ${skillName}`))}`;
          const bodyLines = expanded
            ? renderMarkdownBody(this, self.skillBlock?.content ?? "", contentWidth, theme)
            : [theme.fg("muted", `已载入技能指令：${skillName}`)];
          return frameCard({
            width,
            outputPad: pad,
            borderToken: "border",
            badge,
            meta,
            bodyLines,
            theme,
          });
        } catch {
          return fallback();
        }
      },
      true,
    ),
  );

  // 4. CustomMessageComponent (default box only; custom extension renderers pass through untouched)
  patches.push(
    saveAndPatchRender(
      CustomMessageComponent,
      function (width, orig) {
        const fallback = () => (orig ? orig.call(this, width) : []);
        const self = this as {
          customComponent?: Component;
          message?: { customType?: string; content?: unknown };
          box?: { children?: Component[] };
          outputPad?: number;
        };
        if (self.customComponent) return fallback();
        const theme = getTheme();
        const pad = typeof self.outputPad === "number" ? self.outputPad : 1;
        const contentWidth = width - pad * 2 - 4;
        if (!theme || width < 24 || contentWidth < 10) return fallback();

        try {
          const customType = self.message?.customType?.trim() || "message";
          const badge = `${theme.fg("customMessageLabel", "◈")} ${theme.fg("customMessageLabel", theme.bold(customType))}`;
          // Native default layout inside this.box is [Text("[customType]"), Spacer(1), Markdown/Text]
          const boxChildren = Array.isArray(self.box?.children) ? self.box.children : [];
          const bodyChildren = boxChildren.length > 2 ? boxChildren.slice(2) : boxChildren;
          const rendered: string[] = [];
          for (const child of bodyChildren) {
            if (child && typeof child.render === "function") {
              rendered.push(...child.render(contentWidth));
            }
          }
          const bodyLines = trimOuterBlankLines(rendered);
          // Preserve CustomMessageComponent's leading blank spacer line.
          return [
            "",
            ...frameCard({
              width,
              outputPad: pad,
              borderToken: "borderMuted",
              badge,
              bodyLines,
              theme,
            }),
          ];
        } catch {
          return fallback();
        }
      },
      false,
    ),
  );

  registry[PATCH_KEY] = { patches } satisfies InstalledState;
}

export function uninstallSystemCards(): void {
  const registry = globalThis as Record<string | symbol, unknown>;
  const saved = registry[PATCH_KEY] as InstalledState | undefined;
  if (!saved) return;
  for (const patch of saved.patches) {
    restorePatch(patch);
  }
  delete registry[PATCH_KEY];
}

export default function piUiSystemCardsExtension(pi: ExtensionAPI) {
  let activeTheme: Theme | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      activeTheme = undefined;
      uninstallSystemCards();
      return;
    }
    activeTheme = ctx.ui.theme;
    installSystemCards(() => activeTheme);
  });

  pi.on("session_shutdown", () => {
    activeTheme = undefined;
    uninstallSystemCards();
  });
}
