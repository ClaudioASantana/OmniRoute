import assert from "node:assert/strict";
import test from "node:test";

import {
  encodeAgentRunRequest,
  resolveRequestedModel,
} from "../../open-sse/utils/cursorAgentProtobuf.ts";
import { resolveOneMillionContextModel } from "../../open-sse/utils/cursorAgentProtobuf/requestedModelParameters.ts";
import { decodeFields } from "../../open-sse/utils/cursorAgentProtobuf/wire.ts";

function decodeRequestedModel(payload: Buffer) {
  const agent = decodeFields(payload).find(
    (field) => field.fieldNumber === 1 && field.wireType === 2
  );
  assert.ok(agent && agent.wireType === 2);
  const requested = decodeFields(agent.bytes).find(
    (field) => field.fieldNumber === 9 && field.wireType === 2
  );
  assert.ok(requested && requested.wireType === 2);
  const fields = decodeFields(requested.bytes);
  const modelIdField = fields.find((field) => field.fieldNumber === 1 && field.wireType === 2);
  return {
    modelId: modelIdField && modelIdField.wireType === 2 ? modelIdField.bytes.toString("utf8") : "",
    parameters: fields
      .filter((field) => field.fieldNumber === 3 && field.wireType === 2)
      .map((field) => {
        assert.equal(field.wireType, 2);
        if (field.wireType !== 2) throw new Error("expected length-delimited parameter");
        const param = decodeFields(field.bytes);
        const idField = param.find((value) => value.fieldNumber === 1 && value.wireType === 2);
        const valueField = param.find((value) => value.fieldNumber === 2 && value.wireType === 2);
        return {
          id: idField && idField.wireType === 2 ? idField.bytes.toString("utf8") : "",
          value: valueField && valueField.wireType === 2 ? valueField.bytes.toString("utf8") : "",
        };
      }),
  };
}

const FLATTENED_NON_1M_IDS = [
  "claude-opus-5-thinking-high",
  "claude-opus-5-medium",
  "claude-opus-5-low",
  "claude-opus-5-5-high",
  "claude-sonnet-5-high",
  "claude-sonnet-5-thinking-xhigh",
  "claude-opus-4-8-high",
  "claude-fable-5-1-thinking-high",
  "gpt-5.6-sol-high",
  "gpt-5.6-terra-medium",
  "gpt-5.6-luna-max",
] as const;

test("resolveRequestedModel keeps flattened Cursor wire ids verbatim without liveCatalogIds", () => {
  for (const id of FLATTENED_NON_1M_IDS) {
    assert.deepEqual(resolveRequestedModel(id), { modelId: id, parameters: [] }, id);
  }
});

const FLATTENED_1M_CASES = [
  ["claude-opus-5-medium-1m", "claude-opus-5-medium"],
  ["claude-opus-5-thinking-xhigh-1m", "claude-opus-5-thinking-xhigh"],
  ["claude-opus-5-thinking-max-fast-1m", "claude-opus-5-thinking-max-fast"],
  ["claude-sonnet-5-thinking-max-1m", "claude-sonnet-5-thinking-max"],
  ["claude-4.6-sonnet-high-thinking-1m", "claude-4.6-sonnet-high-thinking"],
  ["gpt-5.6-sol-xhigh-1m", "gpt-5.6-sol-xhigh"],
] as const;

test("resolveRequestedModel preserves flattened wire modelId + context=1m for synthetic -1m variants", () => {
  for (const [catalogId, expectedWireId] of FLATTENED_1M_CASES) {
    assert.deepEqual(
      resolveRequestedModel(catalogId),
      {
        modelId: expectedWireId,
        parameters: [{ id: "context", value: "1m" }],
      },
      catalogId
    );
  }
  assert.equal(resolveOneMillionContextModel("gpt-5.6-sol-max-fast-1m"), null);
  assert.equal(
    resolveRequestedModel("gpt-5.6-sol-max-fast-1m").parameters.some((p) => p.id === "context"),
    false
  );
});

test("encodeAgentRunRequest encodes flattened modelId and context=1m without bare claude-opus-5", () => {
  const buf = encodeAgentRunRequest({ modelId: "claude-opus-5-medium-1m", userText: "hi" });
  const decoded = decodeRequestedModel(buf);
  assert.deepEqual(decoded, {
    modelId: "claude-opus-5-medium",
    parameters: [{ id: "context", value: "1m" }],
  });
  assert.notEqual(decoded.modelId, "claude-opus-5");
});
