import test from "node:test";
import assert from "node:assert/strict";

const { classifyRequestComplexity } =
  await import("../../open-sse/services/autoCombo/complexityRouter.ts");

// Complexity-aware routing must judge the task in the user's last message, in pt-BR as well as
// English. Live repro (2026-12-15, combo roteador-inteligente): the hard pt-BR prompt below was
// logged as "level=trivial score=3", while Claude Code traffic came out "complex" for any message
// because the whole history and the tool list were scored instead of the request.

const HARD_PT =
  "Refatore o módulo de roteamento distribuído para suportar consistência eventual entre " +
  "réplicas, analisando a complexidade assintótica, condições de corrida e invariantes de " +
  "concorrência. Implemente em TypeScript com testes.";
const HARD_EN =
  "Refactor the distributed routing module to support eventual consistency across replicas, " +
  "analyzing the asymptotic complexity, race conditions and concurrency invariants. Implement " +
  "it in TypeScript with tests.";
const HARD_PT_NO_ACCENTS =
  "Refatore o modulo de roteamento distribuido para suportar consistencia eventual entre " +
  "replicas, analisando a complexidade assintotica, condicoes de corrida e invariantes de " +
  "concorrencia. Implemente em TypeScript com testes.";

const EASY_PT = [
  "Oi, tudo bem?",
  "Qual é a capital da França?",
  "Traduza 'bom dia' para o inglês.",
  "Me conta uma piada curta.",
  "Obrigado, pode commitar.",
];

const HIGH = ["complex", "expert"];
const LOW = ["trivial", "simple"];

const user = (content: unknown) => ({ role: "user", content });

test("a hard pt-BR engineering prompt is classified complex or higher", () => {
  const c = classifyRequestComplexity({ messages: [user(HARD_PT)] });
  assert.ok(HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});

test("pt-BR without accents scores the same as the accented prompt", () => {
  const accented = classifyRequestComplexity({ messages: [user(HARD_PT)] });
  const plain = classifyRequestComplexity({ messages: [user(HARD_PT_NO_ACCENTS)] });
  assert.equal(plain.score, accented.score);
});

test("the English version of the hard prompt is classified complex or higher", () => {
  const c = classifyRequestComplexity({ messages: [user(HARD_EN)] });
  assert.ok(HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});

test("easy pt-BR prompts stay trivial or simple", () => {
  for (const prompt of EASY_PT) {
    const c = classifyRequestComplexity({ messages: [user(prompt)] });
    assert.ok(LOW.includes(c.level), `"${prompt}" got level=${c.level} score=${c.score}`);
  }
});

test("pt-BR reasoning and domain vocabulary is recognised", () => {
  const c = classifyRequestComplexity({
    messages: [
      user(
        "Primeiro, analise passo a passo a hipótese e a metodologia do estudo; portanto, " +
          "compare os resultados empíricos e justifique a conclusão."
      ),
    ],
  });
  assert.ok(c.signals.includes("reasoning-depth"), `signals=${c.signals.join(",")}`);
  assert.ok(c.signals.includes("domain-specificity"), `signals=${c.signals.join(",")}`);
});

// A Claude Code style conversation: Anthropic content arrays, a long code-heavy history,
// a system-reminder text part, a tool_result turn and a large tool list.
const CODE_HISTORY =
  "```ts\nimport { x } from 'y';\nexport class Router { async route() { const a = 1; } }\n" +
  "function helper(a: number) { return a * 2; }\n```\n".repeat(40);
const TOOLS = Array.from({ length: 25 }, (_, i) => ({
  type: "function",
  function: { name: `tool_${i}`, description: "x", parameters: {} },
}));

function claudeCodeConversation(lastUserText: string) {
  return {
    messages: [
      user([{ type: "text", text: "Leia o projeto e me explique a arquitetura." }]),
      { role: "assistant", content: [{ type: "text", text: CODE_HISTORY }] },
      user([{ type: "tool_result", tool_use_id: "t1", content: CODE_HISTORY }]),
      { role: "assistant", content: [{ type: "text", text: CODE_HISTORY }] },
      user([
        {
          type: "text",
          text: "<system-reminder>\nimport const async function class refactor\n</system-reminder>",
        },
        { type: "text", text: lastUserText },
      ]),
    ],
    tools: TOOLS,
  };
}

test("in a Claude Code conversation, a trivial last message is not complex", () => {
  const c = classifyRequestComplexity(claudeCodeConversation("Valeu, pode commitar."));
  assert.ok(!HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});

// The same conversation after translation to OpenAI chat format: string contents, tool results
// as role "tool".
function openAiConversation(lastUserText: string) {
  return {
    messages: [
      user("Leia o projeto e me explique a arquitetura."),
      { role: "assistant", content: CODE_HISTORY },
      { role: "tool", content: CODE_HISTORY },
      { role: "assistant", content: CODE_HISTORY },
      user(
        "<system-reminder>\nimport const async function class refactor\n</system-reminder>\n" +
          lastUserText
      ),
    ],
    tools: TOOLS,
  };
}

test("in an OpenAI-format agent conversation, a trivial last message is not complex", () => {
  const c = classifyRequestComplexity(openAiConversation("Valeu, pode commitar."));
  assert.ok(!HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});

test("in an OpenAI-format agent conversation, a hard last message is complex or higher", () => {
  const c = classifyRequestComplexity(openAiConversation(HARD_PT));
  assert.ok(HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});

test("in a Claude Code conversation, a hard last message outranks a trivial one", () => {
  const easy = classifyRequestComplexity(claudeCodeConversation("Valeu, pode commitar."));
  const hard = classifyRequestComplexity(claudeCodeConversation(HARD_PT));
  assert.ok(HIGH.includes(hard.level), `got level=${hard.level} score=${hard.score}`);
  assert.ok(hard.score - easy.score >= 20, `hard=${hard.score} easy=${easy.score}`);
});

test("a trailing tool_result turn does not hide the user's request", () => {
  const conv = claudeCodeConversation(HARD_PT);
  conv.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Read", input: {} }] },
    user([{ type: "tool_result", tool_use_id: "t2", content: "ok" }])
  );
  const c = classifyRequestComplexity(conv);
  assert.ok(HIGH.includes(c.level), `got level=${c.level} score=${c.score}`);
});
