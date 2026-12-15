import type { SpecificityBreakdown, RuleInput } from "./specificityTypes";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(messages: Array<{ content?: string | unknown }>): number {
  return messages.reduce((sum, msg) => {
    if (typeof msg.content === "string") return sum + estimateTokens(msg.content);
    if (Array.isArray(msg.content)) {
      return (
        sum +
        msg.content.reduce(
          (s: number, part: unknown) =>
            s +
            (typeof (part as { text?: string })?.text === "string"
              ? estimateTokens((part as { text: string }).text)
              : 0),
          0
        )
      );
    }
    return sum;
  }, 0);
}

// Coding harnesses (Claude Code, Codex) wrap protocol text in fixed tags inside user messages.
// That text is full of code words and says nothing about the task, so classifiers skip it.
// The list is explicit on purpose: any other XML-like text is the user's own.
// shortcut: no user-agent gate, because the callers do not pass one; add it when they do.
const HARNESS_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ["<system-reminder>", "</system-reminder>"],
  ["<local-command-caveat>", "</local-command-caveat>"],
  ["<local-command-stdout>", "</local-command-stdout>"],
  ["<local-command-stderr>", "</local-command-stderr>"],
  ["<command-name>", "</command-name>"],
  ["<command-message>", "</command-message>"],
  ["<command-args>", "</command-args>"],
  ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
  ["<environment_context>", "</environment_context>"],
  ["<skill>", "</skill>"],
  ["<turn_aborted>", "</turn_aborted>"],
  ["<subagent_notification>", "</subagent_notification>"],
  ["<codex_internal_context", "</codex_internal_context>"],
  ["<goal_context>", "</goal_context>"],
  ["<recommended_plugins>", "</recommended_plugins>"],
  ["<user_shell_command>", "</user_shell_command>"],
];

/** Remove harness wrapper blocks from text before intent or complexity classification. */
export function stripHarnessWrappers(text: string): string {
  let out = text;
  for (const [open, close] of HARNESS_WRAPPERS) {
    let kept = "";
    let pos = 0;
    while (true) {
      const start = out.indexOf(open, pos);
      if (start === -1) break;
      const end = out.indexOf(close, start + open.length);
      // No close after this open means none after a later open: stop, keep the text.
      if (end === -1) break;
      kept += out.slice(pos, start);
      pos = end + close.length;
    }
    out = pos === 0 ? out : kept + out.slice(pos);
  }
  return out;
}

/** Text a human wrote in one message: a string, or the text parts of a content array. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: unknown; text?: unknown };
      if (typeof p?.text !== "string") return "";
      // tool_result / tool_use parts carry tool output, not the request.
      if (p.type !== undefined && p.type !== "text" && p.type !== "input_text") return "";
      return p.text;
    })
    .join("\n");
}

/**
 * The text the complexity rules judge: the task, not the conversation.
 *
 * With roles, that is the latest user message that still has human text once harness
 * wrappers are removed — a tool_result-only turn or a lone system-reminder is skipped, so an
 * agent loop keeps judging the request that started it. Scoring the whole history made every
 * coding-agent turn look complex (its code and tool output are in the history) and every short
 * follow-up inherit that. Role-less inputs keep the old behaviour: all messages joined.
 */
function classifiableText(input: RuleInput): string {
  const messages = input.messages;
  if (messages.some((m) => typeof m?.role === "string")) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== "user") continue;
      const text = stripHarnessWrappers(messageText(messages[i].content)).trim();
      if (text) return text;
    }
    return "";
  }
  return messages.map((m) => stripHarnessWrappers(messageText(m?.content))).join("\n");
}

/** Lower-case and drop diacritics, so "concorrência" and "concorrencia" match one pattern. */
function normalizeForKeywords(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

/** How many patterns appear at least once. Presence, not frequency: repeating a word adds nothing. */
function countPresent(text: string, patterns: readonly RegExp[]): number {
  return patterns.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
}

// Keyword lists match normalized text (lower case, no diacritics), English and pt-BR together.

/** Software-engineering task vocabulary: asks to build or change code, even with no code shown. */
const ENGINEERING_TASK_TERMS: readonly RegExp[] = [
  /\brefac?tor\w*/, // refactor, refatore, refatoração
  /\bimplement\w*/, // implement, implemente, implementação
  /\bmodul(?:o|e|os|es)\b/,
  /\bdistribu(?:ted|ido|ida|idos|idas)\b/,
  /\breplica(?:s|tion|cao|coes)?\b/,
  /\b(?:concurren\w*|concorren\w*|parallel\w*|paralel\w*|multithread\w*)/,
  /\b(?:typescript|javascript|python|rust|golang|java|kotlin|sql)\b/,
  /\b(?:tests|testes|unit tests?|testes? unitarios?|test coverage|cobertura de testes)\b/,
  /\b(?:api|endpoints?|schema|database|banco de dados|migration|migracao)\b/,
  /\b(?:algorit\w*|data structures?|estruturas? de dados)/,
  /\b(?:debug\w*|depur\w*)/,
  /\b(?:architecture|arquitetura|design patterns?|padr(?:ao|oes) de projeto)\b/,
  /\b(?:optimi[sz]\w*|otimiz\w*|performance|desempenho|latenc\w*|throughput)/,
];

/** Concepts that take deep reasoning to get right, whatever the domain. */
const HARD_CONCEPT_TERMS: readonly RegExp[] = [
  /\b(?:race conditions?|data races?|condic(?:ao|oes) de corrida)\b/,
  /\b(?:deadlocks?|livelocks?|starvation)\b/,
  /\binvariant\w*/, // invariant, invariantes
  /\b(?:eventual consistency|consistencia eventual|linearizab\w*|consensus|consenso distribuido|paxos|raft|crdts?)\b/,
  /\b(?:asymptotic\w*|assintotic\w*|big[- ]o|np[- ]hard|np[- ]complet\w*)/,
  /\b(?:prove|provar|proof|formal proof|prova formal|demonstr(?:e|ar) que)\b/,
  /\btrade[- ]?offs?\b/,
  /\b(?:edge cases?|casos? de borda|casos? limite)\b/,
  /\b(?:dynamic programming|programacao dinamica|recurrence|recorrencia)\b/,
];

/** Analysis verbs and connectives. English connectives are already in detectReasoningDepth. */
const REASONING_TERMS: readonly RegExp[] = [
  /\b(?:analy[sz]\w*|analis\w*|analise)\b/,
  /\b(?:compare|comparing|compar(?:e|ar|ando|acao))\b/,
  /\b(?:evaluate|evaluating|avali\w*)/,
  /\b(?:justify|justifi(?:que|car))\b/,
  /\b(?:explain why|explique (?:por que|porque))\b/,
  /\b(?:primeiro|em seguida|por fim|finalmente)\b/,
  /\b(?:portanto|consequentemente|porque|pois|ja que)\b/,
  /\b(?:passo a passo|vamos pensar|vamos analisar)\b/,
  /\b(?:precisamos|devemos|a abordagem)\b/,
  /\b(?:suponha|considere que|assumindo)\b/,
  /\bse\b.{1,200}?\bentao\b/, // bounded: no quadratic scan on hostile input
];

const MATH_TERMS: readonly RegExp[] = [
  /\b(?:equations?|equac(?:ao|oes))\b/,
  /\b(?:derivatives?|derivad[ao]s?|integrals?|integra(?:l|is))\b/,
  /\b(?:matri(?:x|ces)|matriz(?:es)?)\b/,
  /\b(?:probabilit\w*|probabilidad\w*|estatistic\w*)/,
  /\b(?:theorem\w*|teorema\w*|logarithm\w*|logaritm\w*)/,
  /\b(?:asymptotic\w*|assintotic\w*)/,
  /\bo\(\s*(?:1|n|log n|n log n|n\^?2|2\^n)\s*\)/,
];

export function detectCodeComplexity(input: RuleInput): number {
  const allText = classifiableText(input);

  const codeFenceMatches = allText.match(/```[\s\S]*?```/g);
  const codeBlockCount = codeFenceMatches ? codeFenceMatches.length : 0;

  const inlineCodeMatches = allText.match(/`[^`]+`/g);
  const inlineCodeCount = inlineCodeMatches ? inlineCodeMatches.length : 0;

  const langIndicators = [
    /function\s+\w+\s*\(/gi,
    /const\s+\w+\s*=/gi,
    /import\s+.*from/gi,
    /class\s+\w+/gi,
    /interface\s+\w+/gi,
    /async\s+function/gi,
    /def\s+\w+\s*\(/gi,
    /SELECT\s+.*FROM/gi,
    /\$\{.*\}/g,
  ];
  const langMatches = langIndicators.reduce((sum, re) => {
    const matches = allText.match(re);
    return sum + (matches ? matches.length : 0);
  }, 0);

  const taskTerms = countPresent(normalizeForKeywords(allText), ENGINEERING_TASK_TERMS);

  const raw = codeBlockCount * 5 + inlineCodeCount * 0.5 + langMatches * 2 + taskTerms * 3;
  return Math.min(25, Math.round(raw));
}

export function detectMathComplexity(input: RuleInput): number {
  const allText = classifiableText(input);

  const latexMatches = allText.match(/\$\$[\s\S]*?\$\$|\$[^$]+\$/g);
  const latexCount = latexMatches ? latexMatches.length : 0;

  const mathIndicators = [
    /[+\-*/^]=/g,
    /\b(sin|cos|tan|log|sqrt|sum|prod|int|lim)\b/gi,
    /\b\d+\s*[+\-*/]\s*\d+\s*=/g,
    /∑|∏|∫|√|∞|π/g,
    /\bf'(?:x)?\b/g,
    /\bdx\b/g,
  ];
  const mathMatches = mathIndicators.reduce((sum, re) => {
    const matches = allText.match(re);
    return sum + (matches ? matches.length : 0);
  }, 0);

  const mathTerms = countPresent(normalizeForKeywords(allText), MATH_TERMS);

  const raw = latexCount * 4 + mathMatches * 1.5 + mathTerms * 3;
  return Math.min(20, Math.round(raw));
}

export function detectReasoningDepth(input: RuleInput): number {
  const allText = classifiableText(input);

  const reasoningIndicators = [
    /\b(first|step\s*\d|secondly|finally|therefore|thus|consequently|because|since)\b/gi,
    /\b(let me think|let's reason|let's analyze|step by step|breaking this down)\b/gi,
    /\b(we need to|we must|we should|the approach is|the solution involves)\b/gi,
    /(?:\d+\.\s+)(?:\w+)/g,
    /\b(if\s+.+\s+then\s+|assuming\s+|suppose\s+|consider\s+that)\b/gi,
  ];

  const reasonMatches = reasoningIndicators.reduce((sum, re) => {
    const matches = allText.match(re);
    return sum + (matches ? matches.length : 0);
  }, 0);

  const normalized = normalizeForKeywords(allText);
  const reasoningTerms = countPresent(normalized, REASONING_TERMS);
  const hardConcepts = countPresent(normalized, HARD_CONCEPT_TERMS);

  const messageDepthBonus = Math.min(5, input.messages.length);

  const raw = reasonMatches * 2 + reasoningTerms * 2 + hardConcepts * 4 + messageDepthBonus;
  return Math.min(20, Math.round(raw));
}

export function detectContextSize(input: RuleInput): number {
  const totalTokens = estimateMessageTokens(input.messages);
  if (totalTokens > 64000) return 15;
  if (totalTokens > 32000) return 12;
  if (totalTokens > 16000) return 9;
  if (totalTokens > 8000) return 6;
  if (totalTokens > 4000) return 4;
  if (totalTokens > 1000) return 2;
  return 0;
}

export function detectToolCalling(input: RuleInput): number {
  if (!input.tools || input.tools.length === 0) return 0;

  const toolCount = input.tools.length;
  if (toolCount > 20) return 10;
  if (toolCount > 10) return 8;
  if (toolCount > 5) return 6;
  if (toolCount > 2) return 4;
  return 2;
}

export function detectDomainSpecificity(input: RuleInput): number {
  // Normalized (lower case, no diacritics); each term is "English|pt-BR" so a domain's cap holds.
  const allText = normalizeForKeywords(classifiableText(input));

  const domainTerms: Record<string, RegExp[]> = {
    medical: [
      /\b(?:diagnosis|diagnostico)\b/,
      /\b(?:symptoms|sintomas)\b/,
      /\b(?:treatment|tratamento)\b/,
      /\b(?:patient|paciente)\b/,
      /\b(?:clinical|clinic[oa])\b/,
    ],
    legal: [
      /\b(?:pursuant|nos termos d[oa])\b/,
      /\b(?:statute|estatuto)\b/,
      /\b(?:liability|responsabilidade civil)\b/,
      /\b(?:jurisdiction|jurisdicao)\b/,
      /\b(?:hereby|pelo presente)\b/,
    ],
    scientific: [
      /\b(?:hypothesis|hipotese)\b/,
      /\b(?:methodology|metodologia)\b/,
      /\b(?:empirical|empiric[oa]s?)\b/,
      /\b(?:significant|significativ[oa]s?)\b/,
    ],
    financial: [
      /\b(?:portfolio|carteira de investimentos?)\b/,
      /\b(?:dividend|dividendos?)\b/,
      /\b(?:amortization|amortizacao)\b/,
      /\b(?:arbitrage|arbitragem)\b/,
    ],
  };

  let maxDomainScore = 0;
  for (const [, terms] of Object.entries(domainTerms)) {
    const score = terms.reduce((sum, re) => {
      return sum + (re.test(allText) ? 2 : 0);
    }, 0);
    maxDomainScore = Math.max(maxDomainScore, score);
  }

  return Math.min(10, maxDomainScore);
}

export function getSpecificityBreakdown(input: RuleInput): SpecificityBreakdown {
  return {
    codeComplexity: detectCodeComplexity(input),
    mathComplexity: detectMathComplexity(input),
    reasoningDepth: detectReasoningDepth(input),
    contextSize: detectContextSize(input),
    toolCalling: detectToolCalling(input),
    domainSpecificity: detectDomainSpecificity(input),
  };
}

export function detectConversationDepth(input: RuleInput): number {
  const userMessages = input.messages.filter(
    (m) => (m as { role?: string }).role === "user"
  ).length;
  const assistantMessages = input.messages.filter(
    (m) => (m as { role?: string }).role === "assistant"
  ).length;

  const totalTurns = userMessages + assistantMessages;
  if (totalTurns > 30) return 8;
  if (totalTurns > 20) return 6;
  if (totalTurns > 10) return 4;
  if (totalTurns > 5) return 2;
  return 0;
}

export function detectFileReferences(input: RuleInput): number {
  const allText = classifiableText(input);

  const filePatterns = [
    /(?:\/[\w.-]+){2,}/g,
    /\b\w+:\d+:\d+\b/g,
    /\b(?:diff|patch|merge)\b/gi,
    /\b(?:README|CHANGELOG|TODO)\b/gi,
    /@@[\s+-]+\d+,\d+\s+@@/g,
  ];

  const matches = filePatterns.reduce((sum, re) => {
    return sum + (allText.match(re)?.length || 0);
  }, 0);

  return Math.min(5, matches * 1);
}

export function detectErrorContext(input: RuleInput): number {
  const allText = classifiableText(input);

  const errorPatterns = [
    /\b(?:Error|Exception|TypeError|ReferenceError|SyntaxError)\b/g,
    /\bat\s+[\w.]+\s+\([\w./]+:\d+:\d+\)/g,
    /\b(?:throw|catch|finally)\b/g,
    /\b(?:ERRO|FATAL|WARN)\b/g,
    /\b(?:failed|crashed|unexpected)\b/gi,
    /\bExit code \d+\b/g,
  ];

  const matches = errorPatterns.reduce((sum, re) => {
    return sum + (allText.match(re)?.length || 0);
  }, 0);

  return Math.min(5, matches * 0.5);
}

export function detectEnhancedContextSize(input: RuleInput): number {
  const msgTokens = estimateMessageTokens(input.messages);
  const sysTokens = input.systemPrompt ? estimateTokens(input.systemPrompt) : 0;
  const toolTokens = input.tools
    ? input.tools.reduce(
        (sum, t) =>
          sum +
          estimateTokens(
            JSON.stringify(
              (t as { function?: { description?: string; parameters?: unknown } })?.function || t
            )
          ),
        0
      )
    : 0;

  const total = msgTokens + sysTokens + toolTokens;

  if (total > 100000) return 15;
  if (total > 64000) return 13;
  if (total > 32000) return 10;
  if (total > 16000) return 7;
  if (total > 8000) return 5;
  if (total > 4000) return 3;
  if (total > 1000) return 1;
  return 0;
}

export function getEnhancedSpecificityBreakdown(input: RuleInput): SpecificityBreakdown {
  return {
    codeComplexity: detectCodeComplexity(input),
    mathComplexity: detectMathComplexity(input),
    reasoningDepth: detectReasoningDepth(input),
    contextSize: detectEnhancedContextSize(input),
    toolCalling: detectToolCalling(input),
    domainSpecificity: detectDomainSpecificity(input),
  };
}
