/**
 * Anthropic-native Claude passthrough history sanitizer (chatCore god-file decomposition).
 *
 * Extracted from chatCore.ts so the frozen file does not grow: everything a pure Claude
 * passthrough body must lose before it reaches Anthropic's first-party API, which validates
 * fields that third-party Claude-shape providers accept.
 */

import { redactPassthroughThinkingSignatures } from "./passthroughHelpers.ts";

type AnthropicMessage = {
  role?: unknown;
  content?: unknown;
};

const ANTHROPIC_SERVER_TOOL_USE_ID = /^srvtoolu_[a-zA-Z0-9_]+$/;
const FENCED_CODE_BLOCK_SPLIT_RE = /(```[\s\S]*?```)/g;
const XML_REASONING_TAG_BLOCK_RE =
  /<(think|thinking|thought|internal_thought)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const GEMINI_THINKING_PROCESS_PREAMBLE_RE = /^\s*Thinking Process:\r?\n\r?\n\s*1\.\s+\*\*/;
const TRAILING_FENCED_CODE_BLOCK_RE = /(```(?:(?!```)[\s\S])*```)\s*$/;

function isSignedAnthropicThinkingBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") return false;
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

function stripReasoningLeaksFromText(text: string): string {
  if (GEMINI_THINKING_PROCESS_PREAMBLE_RE.test(text)) {
    const trailingFence = text.match(TRAILING_FENCED_CODE_BLOCK_RE);
    return trailingFence ? trailingFence[1] : "";
  }

  const segments = text.split(FENCED_CODE_BLOCK_SPLIT_RE);
  let changed = false;
  const rebuilt = segments.map((segment, index) => {
    if (index % 2 === 1) return segment;
    const stripped = segment.replace(XML_REASONING_TAG_BLOCK_RE, () => {
      changed = true;
      return "";
    });
    return stripped;
  });

  if (!changed) return text;
  return rebuilt.join("").trim();
}

/**
 * Strip leaked non-Anthropic reasoning traces (XML reasoning tags outside fenced code
 * blocks and Gemini's plain-text `Thinking Process:` preamble) from unsigned assistant
 * turns before replaying history to first-party Anthropic (`claude`).
 *
 * Assistant messages that still carry a `thinking` or `redacted_thinking` block are
 * never mutated, because Anthropic cryptographically verifies signatures across the
 * entire assistant turn. Returns the original `messages` reference when unchanged.
 */
export function stripForeignAssistantReasoningLeaks(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;

  let changed = false;
  const kept: unknown[] = [];

  for (const message of messages as AnthropicMessage[]) {
    if (!message || message.role !== "assistant") {
      kept.push(message);
      continue;
    }

    if (typeof message.content === "string") {
      const nextContent = stripReasoningLeaksFromText(message.content);
      if (nextContent === message.content) {
        kept.push(message);
        continue;
      }
      changed = true;
      if (nextContent.trim().length > 0) {
        kept.push({ ...message, content: nextContent });
      }
      continue;
    }

    if (!Array.isArray(message.content)) {
      kept.push(message);
      continue;
    }

    // Never touch signed Anthropic turns — mutating sibling text invalidates the signature.
    if (message.content.some(isSignedAnthropicThinkingBlock)) {
      kept.push(message);
      continue;
    }

    let messageChanged = false;
    const nextBlocks: unknown[] = [];
    for (const block of message.content) {
      if (!block || typeof block !== "object") {
        nextBlocks.push(block);
        continue;
      }
      const record = block as Record<string, unknown>;
      if (record.type !== "text" || typeof record.text !== "string") {
        nextBlocks.push(block);
        continue;
      }
      const nextText = stripReasoningLeaksFromText(record.text);
      if (nextText === record.text) {
        nextBlocks.push(block);
        continue;
      }
      messageChanged = true;
      if (nextText.trim().length > 0) {
        nextBlocks.push({ ...record, text: nextText });
      }
    }

    if (!messageChanged) {
      kept.push(message);
      continue;
    }
    changed = true;
    if (nextBlocks.length > 0) {
      kept.push({ ...message, content: nextBlocks });
    }
  }

  return changed ? kept : messages;
}

/**
 * Drop `server_tool_use` blocks whose id Anthropic could never have issued, plus
 * every block that references them via `tool_use_id` (their `*_tool_result`).
 *
 * Providers that run their own built-in tools (z.ai/glm `analyze_image`) emit
 * native ids such as `call_…`. In a mixed combo those blocks stay in the client
 * history, and Anthropic validates `server_tool_use.id` against `^srvtoolu_`, so
 * once a later turn routes to Anthropic every request answers 400 and the session
 * cannot recover (9router#3685). The paired result is removed too — an orphan
 * result would be rejected in turn. A message left with no content is removed,
 * matching {@link dropUnsignedPassthroughThinkingBlocks}. Returns the original
 * reference when nothing needs dropping; never mutates its input.
 */
export function dropForeignServerToolUseBlocks(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;

  const foreignIds = new Set<string>();
  for (const message of messages as AnthropicMessage[]) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const { type, id } = block as { type?: unknown; id?: unknown };
      if (type !== "server_tool_use") continue;
      if (typeof id !== "string" || !ANTHROPIC_SERVER_TOOL_USE_ID.test(id)) {
        foreignIds.add(typeof id === "string" ? id : "");
      }
    }
  }
  if (foreignIds.size === 0) return messages;

  const isForeignBlock = (block: unknown): boolean => {
    if (!block || typeof block !== "object") return false;
    const { type, id, tool_use_id } = block as {
      type?: unknown;
      id?: unknown;
      tool_use_id?: unknown;
    };
    if (type === "server_tool_use") {
      return typeof id !== "string" || !ANTHROPIC_SERVER_TOOL_USE_ID.test(id);
    }
    return typeof tool_use_id === "string" && foreignIds.has(tool_use_id);
  };

  let changed = false;
  const kept: unknown[] = [];
  for (const message of messages as AnthropicMessage[]) {
    if (!message || !Array.isArray(message.content) || !message.content.some(isForeignBlock)) {
      kept.push(message);
      continue;
    }
    changed = true;
    const content = message.content.filter((block) => !isForeignBlock(block));
    if (content.length > 0) kept.push({ ...message, content });
  }
  return changed ? kept : messages;
}

/**
 * Sanitize the history of a pure Claude passthrough request bound for Anthropic (`claude`):
 * unsigned thinking blocks (#2454, #12917), foreign `server_tool_use` ids (9router#3685),
 * and leaked non-Anthropic assistant reasoning traces.
 */
export function sanitizeAnthropicPassthroughHistory(messages: unknown): unknown {
  const redacted = redactPassthroughThinkingSignatures(messages);
  const withoutForeignTools = dropForeignServerToolUseBlocks(redacted);
  return stripForeignAssistantReasoningLeaks(withoutForeignTools);
}
