/**
 * Bounded recent-turn transcript extractor for Engine B (Compact Fallback).
 * Compresses fenced code blocks, strips noisy tool outputs, preserves head+tail of latest turn.
 */

const FENCED_CODE_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
const TOOL_XML_RE = /<(?:tool_call|tool_use|tool_result|tool_output|function_call|function_response|antml:invoke|antml:function_calls)[^>]*>[\s\S]*?<\/(?:tool_call|tool_use|tool_result|tool_output|function_call|function_response|antml:invoke|antml:function_calls)>/gi;
const NOISY_LOG_LINE_RE = /^[ \t]*(?:Command exited with code \d+|Exit code:\s*\d+|at\s+\S+\s+\([^)]+:\d+:\d+\))[^\n]*$/gim;
const MAX_CLEAN_INPUT_CHARS = 65_536;

export function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export function cleanMessageText(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  // Bound raw message size before running regexes to avoid pathological backtracking on multi-MB logs.
  const bounded = raw.length > MAX_CLEAN_INPUT_CHARS ? truncateHeadTail(raw, MAX_CLEAN_INPUT_CHARS) : raw;
  let text = bounded.replace(/\r\n/g, '\n');
  text = text.replace(FENCED_CODE_RE, '$1[code block]');
  text = text.replace(TOOL_XML_RE, ' ');
  text = text.replace(NOISY_LOG_LINE_RE, ' ');
  text = text.replace(/(?:\[code block\]\s*){2,}/g, '[code block]\n');
  text = text.replace(/[ \t]{2,}/g, ' ');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/**
 * Truncate long text preserving head (30%) and tail (70%) without splitting surrogate pairs.
 */
export function truncateHeadTail(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  if (maxChars <= 16) return text.slice(-maxChars);
  let headLen = Math.floor(maxChars * 0.3);
  let tailLen = maxChars - headLen - 7; // room for "\n...\n"
  if (headLen > 0) {
    const code = text.charCodeAt(headLen - 1);
    if (code >= 0xd800 && code <= 0xdbff) headLen -= 1;
  }
  let tailStart = text.length - tailLen;
  if (tailStart > 0 && tailStart < text.length) {
    const code = text.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
  }
  return `${text.slice(0, headLen)}\n...\n${text.slice(tailStart)}`;
}

/**
 * Extract the last non-empty visible user message text (for duplicate suppression).
 * @param {readonly any[]} derivedMessages
 * @returns {string}
 */
export function extractLastUserText(derivedMessages) {
  if (!Array.isArray(derivedMessages)) return '';
  for (let i = derivedMessages.length - 1; i >= 0; i--) {
    const msg = derivedMessages[i];
    if (msg?.role === 'user') {
      const text = extractTextFromContent(msg.content).trim();
      if (text.length > 0) return text;
    }
  }
  return '';
}

/**
 * Check whether derivedMessages ends with a completed, predictable human + assistant exchange.
 * @param {readonly any[]} derivedMessages
 * @returns {boolean}
 */
export function hasPredictableTurn(derivedMessages) {
  if (!Array.isArray(derivedMessages) || derivedMessages.length === 0) return false;
  let lastRole = null;
  let hasUser = false;
  let hasAssistantText = false;
  for (const msg of derivedMessages) {
    if (msg?.role === 'user') {
      const text = extractTextFromContent(msg.content).trim();
      if (text.length > 0) {
        hasUser = true;
        lastRole = 'user';
      }
    } else if (msg?.role === 'assistant') {
      const text = extractTextFromContent(msg.content).trim();
      if (text.length > 0) {
        hasAssistantText = true;
        lastRole = 'assistant';
      }
    }
  }
  return hasUser && hasAssistantText && lastRole === 'assistant';
}

/**
 * Build a compact recent-turn transcript (default <= 3200 chars, last 2 turns)
 * with tool names summarized lightly and noisy code/tool dumps removed.
 * @param {readonly any[]} derivedMessages
 * @param {{ maxTurns?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function buildCompactTranscript(derivedMessages, opts = {}) {
  const maxTurns = Math.max(1, Math.min(6, Number(opts.maxTurns) || 2));
  const maxChars = Math.max(800, Math.min(12_000, Number(opts.maxChars) || 3200));
  if (!Array.isArray(derivedMessages) || derivedMessages.length === 0) return '';

  // Group into chronological visible turns: { user, assistant, tools: Set<string> }
  const turns = [];
  let current = null;
  for (const msg of derivedMessages) {
    const role = msg?.role;
    if (role === 'user') {
      const cleaned = cleanMessageText(extractTextFromContent(msg.content));
      if (!cleaned) continue;
      if (current && (current.user || current.assistant)) turns.push(current);
      current = { user: cleaned, assistant: '', tools: new Set() };
    } else if (role === 'assistant') {
      if (!current) current = { user: '', assistant: '', tools: new Set() };
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'tool-call' && typeof block.name === 'string') {
            current.tools.add(block.name);
          }
        }
      }
      const cleaned = cleanMessageText(extractTextFromContent(msg.content));
      if (cleaned) {
        current.assistant = current.assistant ? `${current.assistant}\n${cleaned}` : cleaned;
      }
    }
  }
  if (current && (current.user || current.assistant)) turns.push(current);

  const recent = turns.slice(-maxTurns);
  if (recent.length === 0) return '';

  // Allocate >= 65% budget to the latest turn, remaining split across earlier turns.
  const latestBudget = recent.length === 1 ? maxChars : Math.floor(maxChars * 0.65);
  const olderBudgetEach = recent.length > 1
    ? Math.floor((maxChars - latestBudget) / (recent.length - 1))
    : 0;

  const rendered = recent.map((turn, idx) => {
    const isLatest = idx === recent.length - 1;
    const budget = isLatest ? latestBudget : olderBudgetEach;
    const userBudget = Math.max(120, Math.floor(budget * 0.32));
    const asstBudget = Math.max(200, budget - userBudget);
    const lines = [];
    if (turn.user) lines.push(`User: ${truncateHeadTail(turn.user, userBudget)}`);
    if (turn.tools.size > 0) {
      const toolList = [...turn.tools].slice(0, 6).join(', ');
      lines.push(`[Tools used: ${toolList}]`);
    }
    if (turn.assistant) lines.push(`Assistant: ${truncateHeadTail(turn.assistant, asstBudget)}`);
    return lines.join('\n');
  });

  return rendered.join('\n\n---\n\n');
}
