import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-reasoning-leaks-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { sanitizeAnthropicPassthroughHistory, stripForeignAssistantReasoningLeaks } =
  await import("../../open-sse/handlers/chatCore/anthropicPassthroughHistory.ts");
const { geminiToClaudeResponse } =
  await import("../../open-sse/translator/response/gemini-to-claude.ts");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const originalFetch = globalThis.fetch;

function noopLog() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

async function flushAsyncSideEffects() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  await flushAsyncSideEffects();
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
});

type ClaudeEvent = {
  type: string;
  index?: number;
  content_block?: { type: string; thinking?: string; text?: string };
  delta?: { type: string; thinking?: string; text?: string };
};

function flattenEvents(batches: Array<ClaudeEvent[] | null>): ClaudeEvent[] {
  return batches.flatMap((batch) => batch || []);
}

// ---------------------------------------------------------------------------
// 1. handleChatCore regression for missing `else if (isClaudePassthrough)`
// ---------------------------------------------------------------------------

test("claude passthrough sanitizes unsigned thinking blocks and leaked assistant reasoning before api.anthropic.com", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  let capturedUrl = "";

  globalThis.fetch = async (url, init = {}) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        id: "msg_clean",
        type: "message",
        role: "assistant",
        model: "claude-opus-5",
        content: [{ type: "text", text: "OK" }],
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const body = {
    model: "claude-opus-5",
    max_tokens: 64,
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "analyze this" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "unsigned Gemini thought" },
          {
            type: "text",
            text: "Thinking Process:\n\n1.  **Analyze the Request:**\n    *   Internal scratchpad.",
          },
          { type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_123", content: "ok" }],
      },
    ],
  };

  const result = await handleChatCore({
    body: structuredClone(body),
    modelInfo: { provider: "claude", model: "claude-opus-5", extendedContext: false },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    log: noopLog(),
    clientRawRequest: {
      endpoint: "/v1/messages",
      body: structuredClone(body),
      headers: new Headers({
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "claude-code/2.1.154",
      }),
    },
    userAgent: "claude-code/2.1.154",
  });

  assert.equal(result.success, true);
  assert.ok(capturedUrl.startsWith("https://api.anthropic.com/v1/messages"));
  assert.ok(capturedBody);
  const messages = capturedBody.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  assert.equal(messages.length, 3);
  assert.deepEqual(
    messages[1].content.map((b) => b.type),
    ["tool_use"]
  );
});

// ---------------------------------------------------------------------------
// 2. stripForeignAssistantReasoningLeaks / sanitizeAnthropicPassthroughHistory
// ---------------------------------------------------------------------------

test("strips XML reasoning tags from unsigned assistant text blocks and string content", () => {
  const messages = [
    { role: "user", content: "Explain <think>keep user tag</think>" },
    {
      role: "assistant",
      content: "<think>hidden</think>\nVisible answer",
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret", signature: "" },
        {
          type: "text",
          text: "<thinking>step 1</thinking><thought>step 2</thought><internal_thought>step 3</internal_thought>Done.",
        },
      ],
    },
  ];

  const sanitized = sanitizeAnthropicPassthroughHistory(messages) as Array<{
    role: string;
    content: unknown;
  }>;

  assert.equal(sanitized[0].content, "Explain <think>keep user tag</think>");
  assert.equal(sanitized[1].content, "Visible answer");
  assert.deepEqual(sanitized[2].content, [{ type: "text", text: "Done." }]);
});

test("preserves XML reasoning tags inside fenced code blocks and never touches user or tool_result", () => {
  const fencedExample = "Here is an example:\n```html\n<think>example</think>\n```";
  const messages = [
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "<think>raw</think>" }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: fencedExample }],
    },
  ];

  const out = stripForeignAssistantReasoningLeaks(messages);
  assert.equal(out, messages, "reference preserved when only fenced tags or user turns exist");
});

test("never mutates assistant turns carrying a signed thinking or redacted_thinking block", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "signed", signature: "sig_valid_abc" },
        {
          type: "text",
          text: "<think>do not touch</think>\nThinking Process:\n\n1.  **Keep intact**",
        },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque_encrypted_blob" },
        { type: "text", text: "<thought>keep</thought> answer" },
      ],
    },
  ];

  const out = sanitizeAnthropicPassthroughHistory(messages);
  assert.equal(out, messages, "signed assistant turns must keep exact reference");
});

test("strips leaked Gemini Thinking Process preamble while preserving sibling tool_use and trailing fenced JSON", () => {
  const messages = [
    { role: "user", content: "name this session" },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            "Thinking Process:\n\n1.  **Understand the Goal**: Generate JSON.\n" +
            '    ```json\n    {"title": "Draft"}\n    ```\n' +
            '    Looks solid and fully compliant.```json\n{\n  "title": "Saudação inicial"\n}\n```',
        },
      ],
    },
    { role: "user", content: "run ls" },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Thinking Process:\n\n1.  **Analyze the Request**:\n    *   Run ls tool.",
        },
        { type: "tool_use", id: "toolu_abc", name: "Bash", input: { command: "ls" } },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Thinking Process:\n\n1.  **Only thinking**:\n    *   No trailing block.",
        },
      ],
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Our Thinking Process: here is a normal paragraph explaining our design.",
        },
      ],
    },
  ];

  const out = stripForeignAssistantReasoningLeaks(messages) as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;

  assert.equal(out.length, 5, "empty assistant turn after stripping is dropped");
  assert.deepEqual(out[1].content, [
    { type: "text", text: '```json\n{\n  "title": "Saudação inicial"\n}\n```' },
  ]);
  assert.deepEqual(out[3].content, [
    { type: "tool_use", id: "toolu_abc", name: "Bash", input: { command: "ls" } },
  ]);
  assert.equal(
    out[4].content[0].text,
    "Our Thinking Process: here is a normal paragraph explaining our design."
  );
});

test("returns the exact input reference when nothing needs stripping", () => {
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
  ];
  assert.equal(stripForeignAssistantReasoningLeaks(messages), messages);
  assert.equal(stripForeignAssistantReasoningLeaks(null), null);
});

// ---------------------------------------------------------------------------
// 3. geminiToClaudeResponse textual reasoning tags
// ---------------------------------------------------------------------------

test("geminiToClaudeResponse routes split <think> and <thinking> tags into thinking blocks", () => {
  const state: Record<string, unknown> = {};
  const chunks = [
    {
      responseId: "resp-tags-1",
      modelVersion: "gemini-3.5-flash-lite",
      candidates: [{ content: { parts: [{ text: "Before <th" }] } }],
    },
    {
      candidates: [{ content: { parts: [{ text: "ink>secret " }] } }],
    },
    {
      candidates: [{ content: { parts: [{ text: "plan</th" }] } }],
    },
    {
      candidates: [
        { content: { parts: [{ text: "ink>Middle <thinking>deep</thinking> After" }] } },
      ],
    },
    {
      candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }],
    },
  ];

  const events = flattenEvents(
    chunks.map((c) => geminiToClaudeResponse(c, state) as ClaudeEvent[] | null)
  );

  const thinkingText = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "thinking_delta")
    .map((e) => e.delta?.thinking ?? "")
    .join("");
  const visibleText = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta?.text ?? "")
    .join("");

  assert.equal(thinkingText, "secret plandeep");
  assert.equal(visibleText, "Before Middle  After");

  const open = new Set<number>();
  for (const ev of events) {
    if (ev.type === "content_block_start" && typeof ev.index === "number") open.add(ev.index);
    if (ev.type === "content_block_stop" && typeof ev.index === "number") {
      assert.ok(open.delete(ev.index), `block ${ev.index} should be open before stopping`);
    }
  }
  assert.equal(open.size, 0);
});

test("geminiToClaudeResponse keeps <think> inside Markdown fenced code blocks as text_delta", () => {
  const state: Record<string, unknown> = {};
  const chunks = [
    {
      responseId: "resp-fence-1",
      modelVersion: "gemini-3.5-flash-lite",
      candidates: [
        { content: { parts: [{ text: "Example:\n```html\n<think>example</think>\n```\nDone" }] } },
      ],
    },
    {
      candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }],
    },
  ];

  const events = flattenEvents(
    chunks.map((c) => geminiToClaudeResponse(c, state) as ClaudeEvent[] | null)
  );

  const thinkingDeltas = events.filter(
    (e) => e.type === "content_block_delta" && e.delta?.type === "thinking_delta"
  );
  const visibleText = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta?.text ?? "")
    .join("");

  assert.equal(thinkingDeltas.length, 0);
  assert.equal(visibleText, "Example:\n```html\n<think>example</think>\n```\nDone");
});

test("geminiToClaudeResponse flushes trailing partial <th prefix as text_delta on finishReason", () => {
  const state: Record<string, unknown> = {};
  const chunks = [
    {
      responseId: "resp-partial-1",
      modelVersion: "gemini-3.5-flash-lite",
      candidates: [{ content: { parts: [{ text: "Compare a <th" }] } }],
    },
    {
      candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }],
    },
  ];

  const events = flattenEvents(
    chunks.map((c) => geminiToClaudeResponse(c, state) as ClaudeEvent[] | null)
  );

  const visibleText = events
    .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
    .map((e) => e.delta?.text ?? "")
    .join("");

  assert.equal(visibleText, "Compare a <th");
});

// ---------------------------------------------------------------------------
// 4. stream.ts Gemini part.thought === true call-log accumulation
// ---------------------------------------------------------------------------

test("stream.ts routes Gemini part.thought === true to reasoning_content instead of content", async () => {
  let completedPayload: {
    responseBody?: {
      choices?: Array<{
        message?: { content?: string | null; reasoning_content?: string };
      }>;
    };
  } | null = null;

  const transform = createSSETransformStreamWithLogger(
    FORMATS.ANTIGRAVITY,
    FORMATS.CLAUDE,
    "antigravity",
    null,
    null,
    "gemini-3.5-flash-lite",
    "conn-test",
    { messages: [{ role: "user", content: "hi" }] },
    (payload) => {
      completedPayload = payload as typeof completedPayload;
    }
  );

  const encoder = new TextEncoder();
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();

  const readAll = (async () => {
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return chunks;
  })();

  await writer.write(
    encoder.encode(
      `data: ${JSON.stringify({
        response: {
          responseId: "resp-stream-1",
          modelVersion: "gemini-3.5-flash-lite",
          candidates: [
            {
              content: {
                parts: [{ thought: true, text: "Thinking Process: internal plan" }],
              },
            },
          ],
        },
      })}\n\n`
    )
  );

  await writer.write(
    encoder.encode(
      `data: ${JSON.stringify({
        response: {
          candidates: [
            {
              content: {
                parts: [{ text: "Final answer" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
        },
      })}\n\n`
    )
  );

  await writer.close();
  await readAll;

  assert.ok(completedPayload?.responseBody?.choices?.[0]?.message);
  const message = completedPayload.responseBody.choices[0].message;
  assert.equal(message.content, "Final answer");
  assert.equal(message.reasoning_content, "Thinking Process: internal plan");
});
