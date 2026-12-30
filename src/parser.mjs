/**
 * Streaming multi-line parser & strict quality filter for composer predictions.
 *
 * Key properties:
 * - Zero JSON overhead: streams Line 1 to the UI on the very first safe token.
 * - Sentinel prefix guard: suppresses "N" / "NO" / "NON" / "NONE" / "NO_SUGGESTION" flicker while streaming.
 * - Hard guards (learned from Codex, Claude Code, and Oh My Pi):
 *   Unicode scalar length <= maxHintChars (<= 240), single-line, no control chars / U+2028 / U+2029,
 *   rejects assistant voice, generic filler, duplicates of last user prompt, and prompt-template echoes.
 */

import { clampInt, MAX_CANDIDATES, MAX_HINT_CHARS } from './contracts.mjs';

const SENTINELS = ['NONE', 'NO_SUGGESTION', 'NULL', '(NO SUGGESTION)', '_(NO SUGGESTION)_'];

const ASSISTANT_VOICE_RE = /^(?:would you like me to|shall i|do you want me to|i can help|i'll |let me |here(?:'s| is) |sure,? i can|需要我帮你|要我帮你|我可以帮你|我来帮你|让我来|要不要我)/i;
const FILLER_ONLY_RE = /^(?:ok|okay|thanks|thank you|thx|got it|sounds good|looks good|lgtm|continue|go ahead|yes|no|好的|好哒|谢谢|感谢|收到|明白|明白了|继续|嗯|嗯嗯|可以|行)[.!。！？~\s]*$/i;
const INSTRUCTION_ECHO_RE = /(?:at most \d+ characters|one line|no alternatives|output literally none|do not call any tools|plain text only|user'?s first-person voice|completed-work rule)/i;
const CONTROL_OR_LINE_SEP_RE = /[\u0000-\u001F\u007F\u2028\u2029]/;

export function unicodeLength(str) {
  let count = 0;
  for (const _ of str) count += 1;
  return count;
}

/**
 * Strip accidental leading numbering/bullets/quotes if a smaller model slips them in.
 */
export function normalizeCandidateLine(raw) {
  if (typeof raw !== 'string') return '';
  let line = raw.trim();
  if (!line) return '';
  // Strip markdown list/number prefixes like "1. ", "- ", "* ", "• "
  line = line.replace(/^(?:[-*•]\s+|\d+[.)、]\s*)/, '').trim();
  // Strip wrapping straight/curly quotes or backticks when matched on both ends
  if (
    (line.startsWith('"') && line.endsWith('"')) ||
    (line.startsWith("'") && line.endsWith("'")) ||
    (line.startsWith('“') && line.endsWith('”')) ||
    (line.startsWith('`') && line.endsWith('`'))
  ) {
    line = line.slice(1, -1).trim();
  }
  return line;
}

export function isSentinel(line) {
  const upper = line.trim().toUpperCase().replace(/[.!。`"'_\s]+$/g, '').replace(/^[`"'_\s]+/g, '');
  return upper === 'NONE' || upper === 'NO_SUGGESTION' || upper === 'NULL' || upper === 'NO SUGGESTION';
}

/**
 * While streaming partial Line 1, hold off emitting if the partial buffer could still become NONE / NO_SUGGESTION / NULL.
 */
export function isPossibleSentinelPrefix(rawLine) {
  const trimmed = normalizeCandidateLine(rawLine).toUpperCase();
  if (!trimmed) return true;
  if (trimmed.length > 20) return false;
  return SENTINELS.some((s) => s.startsWith(trimmed) || trimmed.startsWith(s));
}

function normalizeForDup(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '');
}

/**
 * Validate one candidate line. Returns sanitized string or null if suppressed.
 * @param {string} rawLine
 * @param {{ maxHintChars?: number, lastUserText?: string, exclude?: readonly string[] }} [opts]
 * @returns {string | null}
 */
export function sanitizeCandidate(rawLine, opts = {}) {
  const maxHintChars = clampInt(opts.maxHintChars, 20, MAX_HINT_CHARS, MAX_HINT_CHARS);
  const line = normalizeCandidateLine(rawLine);
  if (!line) return null;
  if (isSentinel(line)) return null;
  if (CONTROL_OR_LINE_SEP_RE.test(line)) return null;
  if (unicodeLength(line) > maxHintChars) return null;
  if (unicodeLength(line) < 2) return null;
  if (ASSISTANT_VOICE_RE.test(line)) return null;
  if (FILLER_ONLY_RE.test(line)) return null;
  if (INSTRUCTION_ECHO_RE.test(line)) return null;

  const norm = normalizeForDup(line);
  if (!norm) return null;
  if (opts.lastUserText && normalizeForDup(opts.lastUserText) === norm) return null;
  if (Array.isArray(opts.exclude)) {
    for (const ex of opts.exclude) {
      if (normalizeForDup(ex) === norm) return null;
    }
  }
  return line;
}

/**
 * Parse a complete multi-line response into 0..maxCandidates clean, deduplicated hints.
 */
export function parseCandidates(rawText, opts = {}) {
  const maxCandidates = clampInt(opts.candidateCount, 1, MAX_CANDIDATES, 3);
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const rawLines = rawText.replace(/\r\n/g, '\n').split('\n');

  // If the very first non-empty line is an explicit NONE/NULL sentinel, abstain cleanly.
  const firstNonEmpty = rawLines.map((l) => normalizeCandidateLine(l)).find(Boolean);
  if (!firstNonEmpty || isSentinel(firstNonEmpty)) return [];

  const out = [];
  const seen = new Set();
  for (const rawLine of rawLines) {
    if (out.length >= maxCandidates) break;
    const clean = sanitizeCandidate(rawLine, opts);
    if (!clean) continue;
    const key = normalizeForDup(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Create an incremental streaming parser that:
 * - Emits live Line 1 partial preview via `onPartial(text)` once safe from NONE flicker.
 * - Signals `shouldStop: true` once `maxCandidates` complete lines or `maxTotalChars` arrive (replaces unsupported `options.stop`).
 */
export function createStreamLineParser(opts = {}) {
  const maxCandidates = clampInt(opts.candidateCount, 1, MAX_CANDIDATES, 3);
  const maxHintChars = clampInt(opts.maxHintChars, 20, MAX_HINT_CHARS, MAX_HINT_CHARS);
  const maxTotalChars = Math.max(400, (maxHintChars + 24) * maxCandidates + 120);
  const onPartial = typeof opts.onPartial === 'function' ? opts.onPartial : null;

  let buffer = '';
  let lastPartialEmitted = '';
  let line1Settled = false;
  let abortedAsSentinel = false;

  return {
    push(delta) {
      if (typeof delta !== 'string' || delta.length === 0) {
        return { shouldStop: false };
      }
      buffer += delta;

      const normalized = buffer.replace(/\r\n/g, '\n');
      const lines = normalized.split('\n');
      const completeLines = lines.slice(0, -1).map((l) => normalizeCandidateLine(l)).filter(Boolean);

      // If Line 1 finished as NONE, stop immediately to save output tokens.
      if (completeLines.length >= 1 && isSentinel(completeLines[0])) {
        abortedAsSentinel = true;
        return { shouldStop: true };
      }

      // Stream Line 1 partial text while it is still being generated (or right as it finishes).
      if (onPartial && !line1Settled) {
        const firstRaw = lines[0];
        if (lines.length > 1) {
          line1Settled = true;
          const clean = sanitizeCandidate(firstRaw, opts);
          if (clean && clean !== lastPartialEmitted) {
            lastPartialEmitted = clean;
            onPartial(clean);
          }
        } else if (!isPossibleSentinelPrefix(firstRaw)) {
          const preview = normalizeCandidateLine(firstRaw);
          if (
            preview.length >= 2 &&
            unicodeLength(preview) <= maxHintChars &&
            !CONTROL_OR_LINE_SEP_RE.test(preview) &&
            !ASSISTANT_VOICE_RE.test(preview) &&
            !INSTRUCTION_ECHO_RE.test(preview) &&
            preview !== lastPartialEmitted
          ) {
            lastPartialEmitted = preview;
            onPartial(preview);
          }
        }
      }

      // Count valid completed lines; early-stop once the model starts emitting extra text
      // beyond maxCandidates (preserving final usage chunks on well-behaved completions).
      let validCompleted = 0;
      for (const l of completeLines) {
        if (sanitizeCandidate(l, opts)) validCompleted += 1;
      }
      const trailingText = lines[lines.length - 1].trim();
      if (
        validCompleted > maxCandidates ||
        (validCompleted >= maxCandidates && trailingText.length > 0) ||
        buffer.length >= maxTotalChars
      ) {
        return { shouldStop: true };
      }
      return { shouldStop: false };
    },

    finish() {
      if (abortedAsSentinel) return [];
      return parseCandidates(buffer, opts);
    },

    raw() {
      return buffer;
    },
  };
}
