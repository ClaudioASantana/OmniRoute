import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cursor-empty-turn-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "cursor-empty-turn-test-secret";

const { CURSOR_EMPTY_TURN_MESSAGE } =
  await import("../../open-sse/executors/cursor/cursorErrors.ts");
const { applyComboTargetExhaustion } =
  await import("../../open-sse/services/combo/targetExhaustion.ts");
const { shouldSkipConnDisable } = await import("../../open-sse/services/combo/comboPredicates.ts");
const { handleComboChat } = await import("../../open-sse/services/combo.ts");

const noop = () => {};
const log = { info: noop, warn: noop, debug: noop, error: noop };

function makeTarget(provider: string, modelStr: string, connectionId: string | null = null) {
  return {
    kind: "model" as const,
    stepId: "s",
    executionKey: "e",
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

test("applyComboTargetExhaustion keeps synthetic Cursor empty-turn 502 model-scoped", () => {
  for (const reason of ["quota_exhausted", "server_error"] as const) {
    const sets = freshSets();
    const { providerExhausted } = applyComboTargetExhaustion(
      makeTarget("cursor", "cursor/glm-5.2-high", "conn-cursor-1"),
      {
        result: { status: 502, headers: new Headers() },
        fallbackResult: { reason },
        errorText: CURSOR_EMPTY_TURN_MESSAGE,
        rawModel: "glm-5.2-high",
        isTokenLimitBreach: false,
        allAccountsRateLimited: false,
        requestScopedFailure: false,
        sets,
        log,
        tag: "COMBO",
        exhaustedLogLevel: "info",
      }
    );

    assert.equal(providerExhausted, false, `502 empty turn (${reason}) must not exhaust provider`);
    assert.equal(
      sets.exhaustedProviders.has("cursor"),
      false,
      `502 empty turn (${reason}) must not add cursor to exhaustedProviders`
    );
    assert.equal(
      sets.exhaustedConnections.size,
      0,
      `502 empty turn (${reason}) must not add cursor connection to exhaustedConnections`
    );
  }
});

test("applyComboTargetExhaustion still exhausts cursor on confirmed 429 quota", () => {
  const sets = freshSets();
  const { providerExhausted } = applyComboTargetExhaustion(
    makeTarget("cursor", "cursor/glm-5.2-high", "conn-cursor-1"),
    {
      result: { status: 429, headers: new Headers() },
      fallbackResult: { reason: "quota_exhausted" },
      errorText: CURSOR_EMPTY_TURN_MESSAGE,
      rawModel: "glm-5.2-high",
      isTokenLimitBreach: false,
      allAccountsRateLimited: false,
      requestScopedFailure: false,
      sets,
      log,
      tag: "COMBO",
      exhaustedLogLevel: "info",
    }
  );

  assert.equal(providerExhausted, true);
  assert.equal(sets.exhaustedProviders.has("cursor"), true);
});

test("shouldSkipConnDisable skips connection cooldown for Cursor empty-turn 502 only", () => {
  assert.equal(
    shouldSkipConnDisable(
      { status: 502, error: CURSOR_EMPTY_TURN_MESSAGE },
      false,
      false,
      "cursor"
    ),
    true
  );
  assert.equal(
    shouldSkipConnDisable(
      { status: 502, error: CURSOR_EMPTY_TURN_MESSAGE },
      false,
      false,
      "cursor-api"
    ),
    true
  );
  assert.equal(
    shouldSkipConnDisable(
      { status: 429, error: CURSOR_EMPTY_TURN_MESSAGE },
      false,
      false,
      "cursor"
    ),
    false
  );
});

test("handleComboChat falls back from cursor/glm-5.2-high empty-turn 502 to cursor/auto on same connection", async () => {
  const calls: string[] = [];
  const handleSingleModel = async (_body: unknown, modelStr: string) => {
    calls.push(modelStr);
    if (modelStr === "cursor/glm-5.2-high") {
      return new Response(
        JSON.stringify({ error: { message: CURSOR_EMPTY_TURN_MESSAGE, type: "api_error" } }),
        {
          status: 502,
          headers: {
            "Content-Type": "application/json",
            "X-OmniRoute-Selected-Connection-Id": "conn-cursor-1",
          },
        }
      );
    }
    return new Response(
      JSON.stringify({
        id: "ok",
        object: "chat.completion",
        model: modelStr,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok from " + modelStr },
            finish_reason: "stop",
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const combo = {
    name: "test-cursor-empty-turn-combo",
    strategy: "priority",
    config: { maxRetries: 0, retryDelayMs: 0 },
    models: [{ model: "cursor/glm-5.2-high" }, { model: "cursor/auto" }],
  };
  const settings = {
    resilience: {
      providerCooldown: { enabled: true },
    },
  };

  const res1 = await handleComboChat({
    body: {
      model: "combo/test-cursor-empty-turn-combo",
      messages: [{ role: "user", content: "hi" }],
    },
    combo,
    handleSingleModel,
    log,
    settings,
    allCombos: [],
  });

  assert.deepEqual(calls, ["cursor/glm-5.2-high", "cursor/auto"]);
  assert.equal(res1.status, 200);

  // Immediately run a second request to confirm cursor/auto was not cooled down by glm-5.2-high's 502.
  calls.length = 0;
  const res2 = await handleComboChat({
    body: {
      model: "combo/test-cursor-empty-turn-combo",
      messages: [{ role: "user", content: "hi" }],
    },
    combo,
    handleSingleModel,
    log,
    settings,
    allCombos: [],
  });

  assert.equal(res2.status, 200);
  assert.ok(calls.includes("cursor/auto"), `expected cursor/auto to remain routable, got ${calls}`);
});
