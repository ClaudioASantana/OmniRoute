/**
 * Streaming textual reasoning-tag splitter (`<think>`, `<thinking>`, `<thought>`,
 * `<internal_thought>`) for response translators targeting Claude Messages API.
 *
 * Mirrors the tag set and partial-tag buffering of `gemini-to-openai.ts`, while
 * ignoring tags that appear inside Markdown fenced code blocks (tracking fence run
 * length across chunks without withholding backticks from downstream Markdown
 * boundary splitting).
 */

export type TextualReasoningSegment = {
  kind: "text" | "reasoning";
  text: string;
};

export interface TextualReasoningState {
  activeTag: string | null;
  tagBuffer: string;
  reasoningBuffer: string;
  fenceRun: number;
  atLineStart: boolean;
  leadingBacktickRun: number;
}

const REASONING_TAG_OPEN_REGEX =
  /<(think|thinking|thought|internal_thought)(?=\s|>|\r?\n)(?:\s[^>]*)?(?:>|\r?\n)/i;
const REASONING_TAG_OPEN_PREFIXES = ["<think", "<thinking", "<thought", "<internal_thought"];

const closeTagRegexCache = new Map<string, RegExp>();
function getCloseTagRegex(tagName: string): RegExp {
  const key = tagName.toLowerCase();
  let regex = closeTagRegexCache.get(key);
  if (!regex) {
    regex = new RegExp(`</${key}>`, "i");
    closeTagRegexCache.set(key, regex);
  }
  return regex;
}

export function createTextualReasoningState(): TextualReasoningState {
  return {
    activeTag: null,
    tagBuffer: "",
    reasoningBuffer: "",
    fenceRun: 0,
    atLineStart: true,
    leadingBacktickRun: 0,
  };
}

function getTrailingOpenTagPrefixStart(text: string): number {
  const lastOpen = text.lastIndexOf("<");
  if (lastOpen < 0) return -1;
  const suffix = text.slice(lastOpen).toLowerCase();
  if (!suffix || suffix.includes(">") || suffix.includes("\n") || suffix.includes("\r")) return -1;
  if (REASONING_TAG_OPEN_PREFIXES.some((prefix) => prefix.startsWith(suffix))) {
    return lastOpen;
  }
  // Also hold an open tag with attributes whose closing `>` has not arrived yet (e.g. `<think attr="`).
  if (/^<(?:think|thinking|thought|internal_thought)\s[^>]*$/i.test(suffix)) {
    return lastOpen;
  }
  return -1;
}

function getTrailingCloseTagPrefixStart(text: string, tagName: string): number {
  const lastClose = text.lastIndexOf("</");
  if (lastClose >= 0) {
    const suffix = text.slice(lastClose).toLowerCase();
    if (!suffix.includes(">") && !suffix.includes("\n") && !suffix.includes("\r")) {
      if (`</${tagName.toLowerCase()}>`.startsWith(suffix)) return lastClose;
    }
  }
  return text.endsWith("<") ? text.length - 1 : -1;
}

/**
 * Advance fenced-code-block tracking across an emitted plain-text slice, then find the
 * earliest position inside `text` where a non-fenced reasoning open tag could possibly
 * start — or return `{ fenced: false, tagMatch }` for an open tag outside fences.
 *
 * Scans line-by-line without buffering backticks so downstream `splitMarkdownBoundary`
 * sees identical chunk boundaries when no reasoning tag is present.
 */
function advanceFenceStateAndFindOpenTag(
  text: string,
  state: TextualReasoningState
): { safeEmit: string; openMatch: RegExpExecArray | null } {
  let cursor = 0;

  while (cursor < text.length) {
    if (state.fenceRun === 0) {
      // Check if a reasoning open tag appears before the next potential fence line.
      const rest = text.slice(cursor);
      const openMatch = REASONING_TAG_OPEN_REGEX.exec(rest);
      const nextNewline = rest.indexOf("\n");

      // Only lines starting at `atLineStart` (with optional up-to-3 spaces) can open a fence.
      if (state.atLineStart) {
        let i = cursor;
        // Count leading backticks continuing from previous chunk if still at line start.
        if (state.leadingBacktickRun === 0) {
          let spaces = 0;
          while (i < text.length && spaces < 3 && text[i] === " ") {
            spaces++;
            i++;
          }
          if (spaces > 0 && i === text.length) {
            // Line still only has indentation; stay atLineStart.
            cursor = text.length;
            break;
          }
        }
        let run = state.leadingBacktickRun;
        while (i < text.length && text[i] === "`") {
          run++;
          i++;
        }
        if (run > 0 && i === text.length) {
          // Chunk ended mid-backtick-run at line start; track count for next chunk.
          state.leadingBacktickRun = run;
          if (run >= 3) {
            state.fenceRun = run;
            state.atLineStart = false;
            state.leadingBacktickRun = 0;
          }
          cursor = text.length;
          break;
        }
        state.leadingBacktickRun = 0;
        if (run >= 3) {
          // Opened a fenced code block (CommonMark: info string cannot contain backticks).
          const infoEnd = text.indexOf("\n", i);
          const info = infoEnd >= 0 ? text.slice(i, infoEnd) : text.slice(i);
          if (!info.includes("`")) {
            state.fenceRun = run;
            if (infoEnd >= 0) {
              cursor = infoEnd + 1;
              state.atLineStart = true;
              continue;
            }
            state.atLineStart = false;
            cursor = text.length;
            break;
          }
        }
      }

      // Not a fence opener on the current line.
      if (openMatch && openMatch.index >= 0) {
        if (nextNewline < 0 || openMatch.index < nextNewline) {
          // Found an open tag on this non-fenced line before any newline/fence!
          const matchAbs = cursor + openMatch.index;
          state.atLineStart = false;
          state.leadingBacktickRun = 0;
          return {
            safeEmit: text.slice(0, matchAbs),
            openMatch,
          };
        }
      }

      if (nextNewline >= 0) {
        cursor += nextNewline + 1;
        state.atLineStart = true;
        state.leadingBacktickRun = 0;
      } else {
        state.atLineStart = false;
        state.leadingBacktickRun = 0;
        cursor = text.length;
      }
    } else {
      // Inside a fenced code block (`state.fenceRun >= 3`): look for closing fence line.
      if (state.atLineStart) {
        let i = cursor;
        if (state.leadingBacktickRun === 0) {
          let spaces = 0;
          while (i < text.length && spaces < 3 && text[i] === " ") {
            spaces++;
            i++;
          }
          if (spaces > 0 && i === text.length) {
            cursor = text.length;
            break;
          }
        }
        let run = state.leadingBacktickRun;
        while (i < text.length && text[i] === "`") {
          run++;
          i++;
        }
        if (run > 0 && i === text.length) {
          state.leadingBacktickRun = run;
          // Cannot know until next char if line ends or more backticks/content follow;
          // if run >= fenceRun and nothing else follows on this line, wait for newline.
          cursor = text.length;
          break;
        }
        state.leadingBacktickRun = 0;
        if (run >= state.fenceRun) {
          // Closing fence line may only have optional spaces/tabs before newline/EOF.
          let j = i;
          while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\r")) {
            j++;
          }
          if (j === text.length || text[j] === "\n") {
            state.fenceRun = 0;
            if (j < text.length && text[j] === "\n") {
              cursor = j + 1;
              state.atLineStart = true;
            } else {
              state.atLineStart = false;
              cursor = text.length;
            }
            continue;
          }
        }
      }

      const nl = text.indexOf("\n", cursor);
      if (nl >= 0) {
        cursor = nl + 1;
        state.atLineStart = true;
        state.leadingBacktickRun = 0;
      } else {
        state.atLineStart = false;
        state.leadingBacktickRun = 0;
        cursor = text.length;
      }
    }
  }

  return { safeEmit: text, openMatch: null };
}

function pushSegment(
  segments: TextualReasoningSegment[],
  kind: "text" | "reasoning",
  text: string
): void {
  if (!text) return;
  const prev = segments[segments.length - 1];
  if (prev && prev.kind === kind) {
    prev.text += text;
  } else {
    segments.push({ kind, text });
  }
}

export function consumeTextualReasoningChunk(
  chunkText: string,
  state: TextualReasoningState
): TextualReasoningSegment[] {
  const segments: TextualReasoningSegment[] = [];
  let remaining = `${state.tagBuffer}${chunkText}`;
  state.tagBuffer = "";

  while (remaining.length > 0) {
    if (state.activeTag) {
      const combined = `${state.reasoningBuffer}${remaining}`;
      state.reasoningBuffer = "";
      const closeRegex = getCloseTagRegex(state.activeTag);
      const closeMatch = closeRegex.exec(combined);

      if (!closeMatch || closeMatch.index < 0) {
        const partialStart = getTrailingCloseTagPrefixStart(combined, state.activeTag);
        if (partialStart >= 0) {
          pushSegment(segments, "reasoning", combined.slice(0, partialStart));
          state.tagBuffer = combined.slice(partialStart);
          return segments;
        }
        pushSegment(segments, "reasoning", combined);
        return segments;
      }

      pushSegment(segments, "reasoning", combined.slice(0, closeMatch.index));
      state.activeTag = null;
      remaining = combined.slice(closeMatch.index + closeMatch[0].length);
      // Opening/closing a reasoning tag does not start a fenced code block; reset line state conservatively.
      state.atLineStart = remaining.startsWith("\n") || remaining.length === 0;
      state.leadingBacktickRun = 0;
      continue;
    }

    const { safeEmit, openMatch } = advanceFenceStateAndFindOpenTag(remaining, state);
    if (!openMatch || openMatch.index < 0) {
      if (state.fenceRun === 0) {
        const partialStart = getTrailingOpenTagPrefixStart(safeEmit);
        if (partialStart >= 0) {
          pushSegment(segments, "text", safeEmit.slice(0, partialStart));
          state.tagBuffer = safeEmit.slice(partialStart);
          return segments;
        }
      }
      pushSegment(segments, "text", safeEmit);
      return segments;
    }

    pushSegment(segments, "text", safeEmit);
    state.activeTag = openMatch[1];
    remaining = remaining.slice(safeEmit.length + openMatch[0].length);
  }

  return segments;
}

export function flushTextualReasoningState(
  state: TextualReasoningState
): TextualReasoningSegment[] {
  const segments: TextualReasoningSegment[] = [];
  if (state.activeTag) {
    const combined = `${state.reasoningBuffer}${state.tagBuffer}`;
    if (combined) pushSegment(segments, "reasoning", combined);
    state.activeTag = null;
    state.reasoningBuffer = "";
    state.tagBuffer = "";
    return segments;
  }
  if (state.tagBuffer) {
    pushSegment(segments, "text", state.tagBuffer);
    state.tagBuffer = "";
  }
  return segments;
}
