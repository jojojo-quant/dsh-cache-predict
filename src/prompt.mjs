/**
 * Codex-calibrated prompt templates for Full-Prefix Fork (Engine A) and Compact Fallback (Engine B).
 *
 * Design lineage:
 * - OpenAI Codex `fallback-1` / `v5`: operations on already-produced material first, grounded continuation second,
 *   single user-voice sentence <= 240 chars, calibrated abstention (NONE only when truly no grounded move).
 * - Oh My Pi / korisame: explicit COMPLETED-WORK RULE (never suggest actions the assistant just finished).
 * - Streaming plain-text multi-line protocol: 1..N lines (best on line 1) for instant TTFT without JSON wait.
 */

import { clampInt, MAX_CANDIDATES, MAX_HINT_CHARS } from './contracts.mjs';

function buildSharedRules({ candidateCount, maxHintChars, locale, exclude }) {
  const count = clampInt(candidateCount, 1, MAX_CANDIDATES, 3);
  const maxChars = clampInt(maxHintChars, 20, MAX_HINT_CHARS, 240);
  const langLine = locale === 'zh'
    ? 'Language: write in Simplified Chinese matching the user tone.'
    : locale === 'en'
      ? 'Language: write in English matching the user tone.'
      : "Language: match the user's language and style from the conversation.";

  const countLine = count === 1
    ? `Output exactly 1 line: the single strongest message the user is most likely to type next (at most ${maxChars} characters).`
    : `Output 1 to ${count} distinct lines, ranked from most likely (Line 1) to secondary alternatives (Lines 2-${count}), each at most ${maxChars} characters.`;

  const excludeBlock = Array.isArray(exclude) && exclude.length > 0
    ? [
        'The user asked for fresh alternatives. Do NOT repeat or trivially rephrase any of these previous suggestions:',
        ...exclude.map((item) => `- ${item}`),
      ].join('\n')
    : '';

  return [
    'Before proposing a new question, first check whether the user likely wants an operation on material already produced (e.g., reuse in a different form, make it easier to read/copy, add more items, fix one flaw just discussed, or make one precise edit).',
    'Otherwise choose the strongest grounded continuation of their active task and concrete objects (files, tests, PRs, commands, choices awaiting approval) rather than a generic follow-up.',
    'COMPLETED-WORK RULE: Never suggest an action the assistant already completed in the latest turn.',
    'Abstention: output literally NONE (alone on one line) ONLY if the conversation is a finished sign-off/thanks or offers no grounded next move at all. Do not return NONE merely because wording has minor uncertainty.',
    langLine,
    countLine,
    'Formatting rules: write strictly in the user\'s first-person voice (never assistant voice like "Would you like me to..." or "需要我帮你..."). Plain text only — NO numbering, NO bullets, NO quotes, NO Markdown, NO explanations, NO JSON, and DO NOT call any tools.',
    'Keep any internal reasoning extremely brief (at most one or two short thoughts) so the suggestions appear immediately.',
    excludeBlock,
  ].filter(Boolean).join('\n');
}

/**
 * Final RequestUserInput appended to the exact derivedMessages prefix (Engine A).
 * Must NEVER be passed via options.system so the conversation's KV prefix stays byte-identical.
 */
export function buildFullPrefixInstruction(opts = {}) {
  return [
    'This is an app-generated request for suggested next user messages. The user did not write this message.',
    'Your output will appear as ghost text in the empty composer; the user can accept, edit, or ignore it, and it will never be sent automatically. Do NOT call any tools.',
    '',
    'Predict what this user is most likely to type next based on the whole conversation above.',
    buildSharedRules(opts),
  ].join('\n');
}

/**
 * Standalone system prompt for Engine B (Compact Fallback when using a separate model or gated off full-prefix).
 */
export function buildCompactSystemPrompt(opts = {}) {
  return [
    'You are a silent chat composer next-message predictor.',
    'Your output appears as gray ghost text in an empty composer and is never sent automatically. Do NOT call any tools.',
    buildSharedRules(opts),
  ].join('\n');
}

export function buildCompactUserMessage(transcript) {
  return [
    'Conversation excerpt (most recent turns):',
    '<conversation>',
    transcript,
    '</conversation>',
    '',
    'Predict the next user message(s) now:',
  ].join('\n');
}
