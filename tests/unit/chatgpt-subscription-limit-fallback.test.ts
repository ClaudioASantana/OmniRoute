import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-chatgpt-sub-limit-fallback-")
);
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "chatgpt-sub-limit-test-secret";

const {
  isChatGptSubscriptionUsageLimitText,
  isSubscriptionQuotaText,
  SUBSCRIPTION_QUOTA_COOLDOWN_MS,
} = await import("../../open-sse/services/quotaTextCooldowns.ts");
const { normalizeStreamFailurePayload } = await import("../../open-sse/utils/streamErrorFormat.ts");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.ts");
const { RateLimitReason } = await import("../../open-sse/config/constants.ts");
const { isRequestScopedUpstreamFailure } =
  await import("../../open-sse/services/combo/comboPredicates.ts");
const { applyComboTargetExhaustion } =
  await import("../../open-sse/services/combo/targetExhaustion.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

const SUBSCRIPTION_SHARING_LIMIT_MSG =
  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const GENUINE_INVALID_INPUT_MSG = "Missing required parameter: 'input[0].role'.";

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

function makeTarget(provider: string, modelStr: string, connectionId: string | null = null) {
  return {
    kind: "model" as const,
    stepId: "s",
    executionKey: `exec-${modelStr}`,
    modelStr,
    provider,
    providerId: provider,
    connectionId,
    weight: 1,
    label: null,
  };
}

function freshSets() {
  return {
    exhaustedProviders: new Set<string>(),
    exhaustedConnections: new Set<string>(),
    transientRateLimitedProviders: new Set<string>(),
  };
}

test("isChatGptSubscriptionUsageLimitText and isSubscriptionQuotaText match Subscription Sharing usage limit only", () => {
  assert.equal(isChatGptSubscriptionUsageLimitText(SUBSCRIPTION_SHARING_LIMIT_MSG), true);
  assert.equal(
    isSubscriptionQuotaText(SUBSCRIPTION_SHARING_LIMIT_MSG.toLowerCase(), "chatgpt"),
    true
  );

  assert.equal(isChatGptSubscriptionUsageLimitText(GENUINE_INVALID_INPUT_MSG), false);
  assert.equal(isSubscriptionQuotaText(GENUINE_INVALID_INPUT_MSG.toLowerCase(), "chatgpt"), false);
});

test("normalizeStreamFailurePayload reclassifies ChatGPT Subscription Sharing limit to 429 usage_limit_reached", () => {
  const limitFailure = normalizeStreamFailurePayload({
    type: "response.failed",
    response: {
      status: "failed",
      error: {
        message: SUBSCRIPTION_SHARING_LIMIT_MSG,
        type: "invalid_request_error",
        param: null,
        code: "",
      },
    },
  });
  assert.ok(limitFailure);
  assert.equal(limitFailure.status, 429);
  assert.equal(limitFailure.code, "usage_limit_reached");
  assert.equal(limitFailure.type, "rate_limit_error");

  const genuine400 = normalizeStreamFailurePayload({
    type: "response.failed",
    response: {
      status: "failed",
      error: {
        message: GENUINE_INVALID_INPUT_MSG,
        type: "invalid_request_error",
        param: "input[0].role",
        code: "",
      },
    },
  });
  assert.ok(genuine400);
  assert.equal(genuine400.status, 400);
  assert.equal(genuine400.type, "invalid_request_error");
});

test("checkFallbackError classifies ChatGPT Subscription Sharing limit as 1h QUOTA_EXHAUSTED on 429 and raw 400", () => {
  for (const status of [429, 400] as const) {
    const res = checkFallbackError(status, SUBSCRIPTION_SHARING_LIMIT_MSG, 0, null, "chatgpt");
    assert.equal(res.shouldFallback, true, `status ${status} must trigger fallback`);
    assert.equal(res.reason, RateLimitReason.QUOTA_EXHAUSTED, `status ${status} reason`);
    assert.equal(res.cooldownMs, SUBSCRIPTION_QUOTA_COOLDOWN_MS, `status ${status} cooldownMs`);
  }
});

test("isRequestScopedUpstreamFailure excludes ChatGPT Subscription Sharing limit while keeping genuine invalid_request_error", () => {
  assert.equal(
    isRequestScopedUpstreamFailure({
      type: "invalid_request_error",
      code: "",
      message: SUBSCRIPTION_SHARING_LIMIT_MSG,
    }),
    false
  );
  assert.equal(
    isRequestScopedUpstreamFailure({
      type: "invalid_request_error",
      code: "",
      message: GENUINE_INVALID_INPUT_MSG,
    }),
    true
  );
});

test("applyComboTargetExhaustion marks chatgpt connection or provider exhausted on Subscription Sharing limit", () => {
  const connSets = freshSets();
  const connRes = applyComboTargetExhaustion(
    makeTarget("chatgpt", "chatgpt/gpt-6-astra", "conn-cgpt-1"),
    {
      result: { status: 429, headers: new Headers() },
      fallbackResult: {
        reason: RateLimitReason.QUOTA_EXHAUSTED,
        cooldownMs: SUBSCRIPTION_QUOTA_COOLDOWN_MS,
      },
      errorText: SUBSCRIPTION_SHARING_LIMIT_MSG,
      rawModel: "gpt-6-astra",
      isTokenLimitBreach: false,
      allAccountsRateLimited: false,
      requestScopedFailure: false,
      sets: connSets,
      log,
      tag: "COMBO",
      exhaustedLogLevel: "info",
    }
  );
  assert.equal(connRes.providerExhausted, true);
  assert.equal(connSets.exhaustedConnections.has("chatgpt:conn-cgpt-1"), true);
  assert.equal(connSets.transientRateLimitedProviders.has("chatgpt"), false);

  const providerSets = freshSets();
  const providerRes = applyComboTargetExhaustion(makeTarget("chatgpt", "chatgpt/gpt-6-astra"), {
    result: { status: 429, headers: new Headers() },
    fallbackResult: {
      reason: RateLimitReason.QUOTA_EXHAUSTED,
      cooldownMs: SUBSCRIPTION_QUOTA_COOLDOWN_MS,
    },
    errorText: SUBSCRIPTION_SHARING_LIMIT_MSG,
    rawModel: "gpt-6-astra",
    isTokenLimitBreach: false,
    allAccountsRateLimited: false,
    requestScopedFailure: false,
    sets: providerSets,
    log,
    tag: "COMBO",
    exhaustedLogLevel: "info",
  });
  assert.equal(providerRes.providerExhausted, true);
  assert.equal(providerSets.exhaustedProviders.has("chatgpt"), true);
  assert.equal(providerSets.transientRateLimitedProviders.has("chatgpt"), false);
});

test("handleComboChat skips remaining chatgpt targets on buffered 429 Subscription Sharing limit and succeeds via claude", async () => {
  const calls: string[] = [];
  const handleSingleModel = async (_body: unknown, modelStr: string) => {
    calls.push(modelStr);
    if (modelStr.startsWith("chatgpt/")) {
      return new Response(
        JSON.stringify({
          error: {
            message: SUBSCRIPTION_SHARING_LIMIT_MSG,
            type: "rate_limit_error",
            code: "usage_limit_reached",
          },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-OmniRoute-Selected-Connection-Id": "conn-cgpt-1",
          },
        }
      );
    }
    return new Response(
      JSON.stringify({
        id: "msg_ok_buffered",
        object: "chat.completion",
        model: modelStr,
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const combo = {
    name: "test-chatgpt-sub-limit-buffered",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0 },
    models: [
      { model: "chatgpt/gpt-6-astra" },
      { model: "chatgpt/gpt-6.1-terra" },
      { model: "chatgpt/gpt-5.6-luna" },
      { model: "claude/claude-sonnet-4-6" },
    ],
  };

  const res = await handleComboChat({
    body: {
      model: "combo/test-chatgpt-sub-limit-buffered",
      messages: [{ role: "user", content: "hi" }],
    },
    combo,
    handleSingleModel,
    log,
    settings: { resilience: { providerCooldown: { enabled: true } } },
    allCombos: [],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["chatgpt/gpt-6-astra", "claude/claude-sonnet-4-6"]);
});

test("handleComboChat skips remaining chatgpt targets on streaming SSE response.failed Subscription Sharing limit and succeeds via claude", async () => {
  const calls: string[] = [];
  const sseFailurePayload =
    `event: response.created\n` +
    `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}\n\n` +
    `event: response.failed\n` +
    `data: ${JSON.stringify({
      type: "response.failed",
      response: {
        id: "resp_1",
        status: "failed",
        error: {
          message: SUBSCRIPTION_SHARING_LIMIT_MSG,
          type: "invalid_request_error",
          param: null,
          code: "",
        },
      },
    })}\n\n`;

  const handleSingleModel = async (_body: unknown, modelStr: string) => {
    calls.push(modelStr);
    if (modelStr.startsWith("chatgpt/")) {
      return new Response(sseFailurePayload, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "X-OmniRoute-Selected-Connection-Id": "conn-cgpt-1",
        },
      });
    }
    return new Response(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1" } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };

  const combo = {
    name: "test-chatgpt-sub-limit-streaming",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0 },
    models: [
      { model: "chatgpt/gpt-6-astra" },
      { model: "chatgpt/gpt-6.1-terra" },
      { model: "chatgpt/gpt-5.6-luna" },
      { model: "claude/claude-sonnet-4-6" },
    ],
  };

  const res = await handleComboChat({
    body: {
      model: "combo/test-chatgpt-sub-limit-streaming",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    },
    combo,
    handleSingleModel,
    log,
    settings: { resilience: { providerCooldown: { enabled: true } } },
    allCombos: [],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(calls, ["chatgpt/gpt-6-astra", "claude/claude-sonnet-4-6"]);
});
