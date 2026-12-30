/**
 * Guardrails, session ledger, turn fingerprinting, and telemetry for dsh-cache-predict.
 *
 * Implements:
 * - Subagent / side-session skip
 * - Local single-slot inference server detection (avoid KV eviction / stalls on Ollama / LM Studio / llama.cpp)
 * - Server-side remote tool detection (auto-downgrade full-prefix to tool-free compact)
 * - Context window budget check (92% threshold)
 * - Per-session single-flight lock + generation cancellation token + cooldown
 * - Transparent unused-streak auto-backoff with explicit resume
 * - Bounded LRU prediction cache + aggregate cache-hit & latency telemetry
 */

import { createHash } from 'node:crypto';
import { extractTextFromContent } from './compact.mjs';

const LOCAL_SINGLE_SLOT_PROVIDERS = new Set([
  'ollama',
  'lmstudio',
  'lm-studio',
  'llamacpp',
  'llama-cpp',
  'llama.cpp',
  'koboldcpp',
  'jan',
  'mlx',
  'mlx-lm',
]);

const SERVER_TOOL_TYPE_RE = /(?:web_search|code_execution|computer_use|file_search|google_search|url_context|bash_202|text_editor_202)/i;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

const MAX_CACHE_SESSIONS = 64;
const CONTEXT_BUDGET_RATIO = 0.92;

/**
 * Skip subagent or side sessions so background workers never trigger composer predictions.
 */
export function isSubagentOrSideSession(session) {
  if (!session || typeof session !== 'object') return false;
  const origin = session.origin ?? session.header?.origin ?? session.meta?.origin ?? session.kind;
  if (origin === 'subagent' || origin === 'side' || origin === 'background') return true;
  if (session.isSubagent === true) return true;
  return false;
}

/**
 * Detect single-slot local inference engines where a full-prefix side call would serialize
 * behind or evict the active session's KV cache.
 * Note: deliberately does NOT block arbitrary localhost URLs because many users proxy
 * cloud APIs through localhost (e.g. LiteLLM / OneAPI).
 */
export function isLocalSingleSlotProvider(provider, modelInfo) {
  const normProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (LOCAL_SINGLE_SLOT_PROVIDERS.has(normProvider)) return true;
  const adapter = typeof modelInfo?.adapter === 'string' ? modelInfo.adapter.trim().toLowerCase() : '';
  if (LOCAL_SINGLE_SLOT_PROVIDERS.has(adapter)) return true;
  const api = typeof modelInfo?.api === 'string' ? modelInfo.api.trim().toLowerCase() : '';
  if (LOCAL_SINGLE_SLOT_PROVIDERS.has(api)) return true;
  return false;
}

/**
 * Detect provider-executed server-side tools (e.g. Anthropic/OpenAI built-in web_search,
 * code_execution, computer_use) that could run remotely during a full-prefix fork even
 * though DSH never executes local tools.
 */
export function hasServerSideTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return false;
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.serverExecuted === true || tool.serverTool === true || tool.providerDefined === true) {
      return true;
    }
    const kind = typeof tool.kind === 'string' ? tool.kind.toLowerCase() : '';
    if (kind === 'server' || kind === 'builtin-server' || kind === 'provider') return true;
    const type = typeof tool.type === 'string' ? tool.type : '';
    if (type && type !== 'function' && type !== 'custom' && SERVER_TOOL_TYPE_RE.test(type)) {
      return true;
    }
  }
  return false;
}

/**
 * Fast, deterministic token count heuristic (handles mixed CJK & ASCII/code).
 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 0.75 + otherCount / 3.5);
}

/**
 * Estimate total input tokens for derivedMessages + tools definition payload.
 * Aligned with DSH 0.4 content blocks (`text`, `reasoning`, `tool-call`, `role: 'tool'`)
 * as well as legacy `thinking` / `tool-result` shapes.
 */
export function estimatePrefixTokens(derivedMessages, tools) {
  let total = 0;
  if (Array.isArray(derivedMessages)) {
    for (const msg of derivedMessages) {
      total += 12;
      if (typeof msg?.content === 'string') {
        total += estimateTextTokens(msg.content);
      } else if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            total += estimateTextTokens(block.text);
          } else if (block?.type === 'reasoning' && typeof block.text === 'string') {
            total += estimateTextTokens(block.text);
          } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
            total += estimateTextTokens(block.thinking);
          } else if (block?.type === 'tool-call') {
            total += 24 + estimateTextTokens(typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? ''));
          } else if (block?.type === 'tool-result' || msg?.role === 'tool') {
            const payload = typeof block?.text === 'string'
              ? block.text
              : (typeof block?.content === 'string' ? block.content : JSON.stringify(block?.content ?? block ?? ''));
            total += 16 + estimateTextTokens(payload);
          } else if (block) {
            total += 24;
          }
        }
      }
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    try {
      total += Math.ceil(JSON.stringify(tools).length / 3.8);
    } catch {
      total += tools.length * 160;
    }
  }
  return total;
}

/**
 * Check whether estimated prefix + output reserve fits comfortably within the model context window.
 */
export function fitsContextWindow(estimatedTokens, contextWindow, outputReserve = 1024) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return true;
  const budget = Math.floor(contextWindow * CONTEXT_BUDGET_RATIO);
  return estimatedTokens + Math.max(0, outputReserve) <= budget;
}

/**
 * Compute a deterministic fingerprint of the current completed conversation turn
 * so repeated requests on the same turn hit memory cache instead of calling the LLM.
 */
export function computeTurnFingerprint(derivedMessages) {
  if (!Array.isArray(derivedMessages) || derivedMessages.length === 0) return 'empty';
  const hash = createHash('sha256');
  hash.update(`len:${derivedMessages.length}\n`);
  const tail = derivedMessages.slice(-4);
  for (const msg of tail) {
    const role = typeof msg?.role === 'string' ? msg.role : '';
    const text = extractTextFromContent(msg?.content);
    hash.update(`${role}:${text.length}:${text.slice(0, 120)}:${text.slice(-120)}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Create a per-host session ledger managing concurrency, generations, cooldowns,
 * transparent backoff, bounded LRU cache, and aggregate telemetry.
 */
export function createSessionLedger() {
  /** @type {Map<string, { inFlight: boolean, generation: number, lastCompletedAt: number, controller: AbortController | null, lastTurnUsage: any, unusedStreak: number, paused: boolean }>} */
  const sessions = new Map();
  /** @type {Map<string, { key: string, result: any, storedAt: number }>} */
  const cache = new Map();

  const stats = {
    startedAt: Date.now(),
    totalRequests: 0,
    memoryCacheHits: 0,
    completedCount: 0,
    emptyCount: 0,
    abortedCount: 0,
    errorCount: 0,
    fullPrefixCount: 0,
    compactCount: 0,
    fallbackCount: 0,
    acceptedCount: 0,
    dismissedCount: 0,
    sumCacheReadTokens: 0,
    sumInputTokens: 0,
    sumCacheWriteTokens: 0,
    sumLatencyMs: 0,
    lastResult: null,
  };

  function getOrCreate(sessionId) {
    let entry = sessions.get(sessionId);
    if (!entry) {
      entry = {
        inFlight: false,
        generation: 0,
        lastCompletedAt: 0,
        controller: null,
        lastTurnUsage: null,
        unusedStreak: 0,
        paused: false,
      };
      sessions.set(sessionId, entry);
    }
    return entry;
  }

  return {
    /**
     * Attempt to acquire the single-flight slot for a session.
     */
    begin(sessionId, opts = {}) {
      const {
        now = Date.now(),
        cooldownMs = 0,
        enabled = true,
        forceRefresh = false,
        unusedStreakLimit = 20,
      } = opts;
      if (!enabled) return { ok: false, reason: 'disabled' };

      const entry = getOrCreate(sessionId);
      if (forceRefresh && entry.paused) {
        entry.paused = false;
        entry.unusedStreak = 0;
      }
      if (entry.paused && unusedStreakLimit > 0) {
        return { ok: false, reason: 'paused', unusedStreak: entry.unusedStreak };
      }
      if (entry.inFlight) {
        return { ok: false, reason: 'in-flight' };
      }
      if (!forceRefresh && cooldownMs > 0 && entry.lastCompletedAt > 0 && now - entry.lastCompletedAt < cooldownMs) {
        return { ok: false, reason: 'cooldown' };
      }

      entry.inFlight = true;
      stats.totalRequests += 1;
      return { ok: true, generation: entry.generation };
    },

    end(sessionId, now = Date.now()) {
      const entry = sessions.get(sessionId);
      if (!entry) return;
      entry.inFlight = false;
      entry.controller = null;
      entry.lastCompletedAt = now;
    },

    registerController(sessionId, controller) {
      const entry = getOrCreate(sessionId);
      entry.controller = controller;
    },

    bumpGeneration(sessionId) {
      const entry = getOrCreate(sessionId);
      entry.generation += 1;
      if (entry.controller) {
        try {
          entry.controller.abort(new Error('session-generation-advanced'));
        } catch {
          // ignore abort listener errors
        }
        entry.controller = null;
      }
      cache.delete(sessionId);
      return entry.generation;
    },

    isCurrentGeneration(sessionId, generation) {
      const entry = sessions.get(sessionId);
      return entry !== undefined && entry.generation === generation;
    },

    recordTurnUsage(sessionId, usage) {
      if (!sessionId || !usage || typeof usage !== 'object') return;
      const entry = getOrCreate(sessionId);
      entry.lastTurnUsage = {
        inputTokens: Number(usage.inputTokens) || 0,
        cacheReadTokens: Number(usage.cacheReadTokens) || 0,
        cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
        recordedAt: Date.now(),
      };
    },

    getLastTurnUsage(sessionId) {
      return sessions.get(sessionId)?.lastTurnUsage ?? null;
    },

    getCached(sessionId, key) {
      const hit = cache.get(sessionId);
      if (!hit || hit.key !== key) return null;
      // Refresh LRU position
      cache.delete(sessionId);
      cache.set(sessionId, hit);
      stats.memoryCacheHits += 1;
      return hit.result;
    },

    setCached(sessionId, key, result) {
      cache.delete(sessionId);
      cache.set(sessionId, { key, result, storedAt: Date.now() });
      if (cache.size > MAX_CACHE_SESSIONS) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    },

    clearSession(sessionId) {
      const entry = sessions.get(sessionId);
      if (entry?.controller) {
        try {
          entry.controller.abort(new Error('session-disposed'));
        } catch {
          // ignore
        }
      }
      sessions.delete(sessionId);
      cache.delete(sessionId);
    },

    recordFeedback(sessionId, action, unusedStreakLimit = 20) {
      const entry = getOrCreate(sessionId);
      if (action === 'accepted') {
        entry.unusedStreak = 0;
        entry.paused = false;
        stats.acceptedCount += 1;
      } else if (action === 'resume') {
        entry.unusedStreak = 0;
        entry.paused = false;
      } else if (action === 'dismissed' || action === 'ignored') {
        if (action === 'dismissed') stats.dismissedCount += 1;
        entry.unusedStreak += 1;
        if (unusedStreakLimit > 0 && entry.unusedStreak >= unusedStreakLimit) {
          entry.paused = true;
        }
      }
      return {
        paused: entry.paused,
        unusedStreak: entry.unusedStreak,
      };
    },

    getSessionState(sessionId) {
      const entry = sessions.get(sessionId);
      return {
        paused: entry?.paused ?? false,
        unusedStreak: entry?.unusedStreak ?? 0,
        inFlight: entry?.inFlight ?? false,
        generation: entry?.generation ?? 0,
      };
    },

    recordOutcome(outcome) {
      if (!outcome || typeof outcome !== 'object') return;
      if (outcome.ok) {
        stats.completedCount += 1;
      } else if (outcome.reason === 'aborted') {
        stats.abortedCount += 1;
      } else if (outcome.reason === 'empty') {
        stats.emptyCount += 1;
      } else {
        stats.errorCount += 1;
      }
      const meta = outcome.meta;
      if (meta) {
        if (meta.strategy === 'full-prefix') stats.fullPrefixCount += 1;
        else if (meta.strategy === 'compact') stats.compactCount += 1;
        if (meta.fallbackReason) stats.fallbackCount += 1;
        if (Number.isFinite(meta.latencyMs)) stats.sumLatencyMs += meta.latencyMs;
        if (meta.usage) {
          stats.sumCacheReadTokens += Number(meta.usage.cacheReadTokens) || 0;
          stats.sumInputTokens += Number(meta.usage.inputTokens) || 0;
          stats.sumCacheWriteTokens += Number(meta.usage.cacheWriteTokens) || 0;
        }
        stats.lastResult = {
          ok: Boolean(outcome.ok),
          reason: outcome.reason ?? null,
          strategy: meta.strategy ?? null,
          fallbackReason: meta.fallbackReason ?? null,
          provider: meta.provider ?? null,
          model: meta.model ?? null,
          cacheHitRate: meta.cacheHitRate ?? null,
          latencyMs: meta.latencyMs ?? null,
          at: Date.now(),
        };
      }
    },

    getStats(sessionId) {
      const totalPromptTokens = stats.sumCacheReadTokens + stats.sumInputTokens;
      const avgCacheHitRate = totalPromptTokens > 0
        ? Math.round((stats.sumCacheReadTokens / totalPromptTokens) * 1000) / 1000
        : null;
      const totalTimed = stats.fullPrefixCount + stats.compactCount;
      const avgLatencyMs = totalTimed > 0 ? Math.round(stats.sumLatencyMs / totalTimed) : null;
      const base = {
        ...stats,
        avgCacheHitRate,
        avgLatencyMs,
        activeSessions: sessions.size,
        cachedSessions: cache.size,
      };
      if (sessionId) {
        base.session = this.getSessionState(sessionId);
      }
      return base;
    },
  };
}
