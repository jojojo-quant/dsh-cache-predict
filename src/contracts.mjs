/**
 * Shared constants, defaults, and request validation for dsh-cache-predict.
 */

export const PLUGIN_NAME = 'cache-predict';
export const PACKAGE_NAME = 'dsh-cache-predict';
export const ROUTE_PREFIX = '/api/cache-predict';
export const ROUTE_PREDICT = '/api/cache-predict';
export const ROUTE_FEEDBACK = '/api/cache-predict/feedback';
export const ROUTE_STATS = '/api/cache-predict/stats';
export const REASON_HEADER = 'x-cache-predict-reason';

export const MAX_BODY_BYTES = 16_384;
export const MAX_CANDIDATES = 3;
export const MAX_HINT_CHARS = 240;
export const MIN_HINT_CHARS = 20;
export const MAX_EXCLUDE_ITEMS = 8;

export const DEFAULTS = Object.freeze({
  enabled: true,
  contextStrategy: 'auto', // 'auto' | 'full-prefix' | 'compact'
  reasoningEffort: 'inherit', // 'inherit' | 'lowest'
  locale: 'auto', // 'auto' | 'zh' | 'en'
  candidateCount: 3,
  maxHintChars: 240,
  maxOutputTokens: 256,
  thinkingMaxOutputTokens: 1536,
  timeoutMs: 20_000,
  perSessionCooldownMs: 0,
  unusedStreakLimit: 20,
  showStats: true,
  provider: '',
  model: '',
  debug: false,
});

export function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

/**
 * Parse POST /api/cache-predict body.
 * @param {unknown} raw
 * @returns {{ ok: true, request: { sessionId: string, stream: boolean, forceRefresh: boolean, locale?: 'zh' | 'en', exclude: string[] } } | { ok: false, reason: string }}
 */
export function parsePredictRequest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'body-not-object' };
  }
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (sessionId.length === 0 || sessionId.length > 200) {
    return { ok: false, reason: 'invalid-session-id' };
  }
  const stream = raw.stream !== false;
  const forceRefresh = raw.forceRefresh === true;
  const locale = raw.locale === 'zh' || raw.locale === 'en' ? raw.locale : undefined;
  const exclude = [];
  if (Array.isArray(raw.exclude)) {
    for (const item of raw.exclude) {
      if (exclude.length >= MAX_EXCLUDE_ITEMS) break;
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed.length > 0 && trimmed.length <= MAX_HINT_CHARS && !exclude.includes(trimmed)) {
          exclude.push(trimmed);
        }
      }
    }
  }
  return {
    ok: true,
    request: { sessionId, stream, forceRefresh, ...(locale ? { locale } : {}), exclude },
  };
}

/**
 * Parse POST /api/cache-predict/feedback body.
 * @param {unknown} raw
 */
export function parseFeedbackRequest(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'body-not-object' };
  }
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  if (sessionId.length === 0 || sessionId.length > 200) {
    return { ok: false, reason: 'invalid-session-id' };
  }
  const action = raw.action;
  if (action !== 'accepted' && action !== 'dismissed' && action !== 'ignored' && action !== 'resume') {
    return { ok: false, reason: 'invalid-action' };
  }
  return { ok: true, request: { sessionId, action } };
}
