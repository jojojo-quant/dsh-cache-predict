/**
 * Host entrypoint for dsh-cache-predict.
 *
 * Mounts:
 * - Volatile Schemastery config (live editable in DSH Plugin Manager without reload)
 * - DSH 0.4 AuxiliaryModel bound slot (`cache-predict`, defaultModel: 'primary', defaultEffort: 'inherit')
 * - Session lifecycle event listeners (immediately cancels stale in-flight predictions on turn/start & user/message)
 * - Authenticated loopback HTTP/NDJSON routes (`/api/cache-predict`, `/feedback`, `/stats`)
 */

import { DEFAULTS, PLUGIN_NAME } from '../src/contracts.mjs';
import { createSessionLedger } from '../src/gate.mjs';
import { registerRoutes } from './routes.mjs';

export const name = PLUGIN_NAME;

/** Required DSH host services. `connection` and `auxiliaryModel` are resolved optionally when present. */
export const inject = ['llm', 'sessions', 'webServer'];

export let Config;

async function loadSchemastery() {
  const loaded = await import('@deepseek-ai/schemastery');
  return loaded.default ?? loaded;
}

try {
  const z = await loadSchemastery();
  Config = z.object({
    enabled: z.boolean().default(DEFAULTS.enabled).volatile(),
    contextStrategy: z.union([z.const('auto'), z.const('full-prefix'), z.const('compact')]).default(DEFAULTS.contextStrategy).volatile(),
    reasoningEffort: z.union([z.const('inherit'), z.const('lowest')]).default(DEFAULTS.reasoningEffort).volatile(),
    locale: z.union([z.const('auto'), z.const('zh'), z.const('en')]).default(DEFAULTS.locale).volatile(),
    candidateCount: z.number().step(1).min(1).max(3).default(DEFAULTS.candidateCount).volatile(),
    maxHintChars: z.number().step(1).min(20).max(240).default(DEFAULTS.maxHintChars).volatile(),
    maxOutputTokens: z.number().step(1).min(32).max(2048).default(DEFAULTS.maxOutputTokens).volatile(),
    thinkingMaxOutputTokens: z.number().step(1).min(128).max(8192).default(DEFAULTS.thinkingMaxOutputTokens).volatile(),
    timeoutMs: z.number().step(1).min(1000).max(120000).default(DEFAULTS.timeoutMs).volatile(),
    perSessionCooldownMs: z.number().step(1).min(0).max(600000).default(DEFAULTS.perSessionCooldownMs).volatile(),
    unusedStreakLimit: z.number().step(1).min(0).max(100).default(DEFAULTS.unusedStreakLimit).volatile(),
    showStats: z.boolean().default(DEFAULTS.showStats).volatile(),
    provider: z.string().default(DEFAULTS.provider).volatile(),
    model: z.string().default(DEFAULTS.model).volatile(),
    debug: z.boolean().default(DEFAULTS.debug).volatile(),
  });
} catch {
  Config = undefined;
}

function readVolatile(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value;
}

/**
 * Resolve host configuration and wrap Cordis Volatile<T> references as live getters.
 * Fails fast if only one of `provider` / `model` is set.
 */
export function resolveConfig(config) {
  const source = config ?? {};
  const snapshot = {};
  for (const [key, raw] of Object.entries(source)) {
    snapshot[key] = readVolatile(raw);
  }
  const hasProvider = typeof snapshot.provider === 'string' && snapshot.provider.trim() !== '';
  const hasModel = typeof snapshot.model === 'string' && snapshot.model.trim() !== '';
  if (hasProvider !== hasModel) {
    throw new Error('cache-predict: provider and model must be configured together');
  }

  const resolved = { ...DEFAULTS };
  for (const [key, value] of Object.entries(snapshot)) {
    if (value !== undefined) resolved[key] = value;
  }
  for (const [key, raw] of Object.entries(source)) {
    if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') {
      Object.defineProperty(resolved, key, {
        get: () => {
          const v = readVolatile(raw);
          return v === undefined ? DEFAULTS[key] : v;
        },
        enumerable: true,
        configurable: true,
      });
    }
  }
  return resolved;
}

/**
 * Bind DSH 0.4 auxiliary-model task slot when available.
 * Intentionally omits `defaultEffort: 'lowest'` so primary-route calls preserve parent reasoning effort
 * and hit Prompt/KV Cache by default unless the user explicitly overrides effort in Settings.
 */
async function loadAuxiliarySlot(ctx) {
  try {
    const mod = await import('@deepseek-ai/dsh-auxiliary-model');
    const AuxiliaryModel = mod.AuxiliaryModel ?? mod.default;
    if (typeof AuxiliaryModel?.bindSlot !== 'function') return undefined;
    return AuxiliaryModel.bindSlot(ctx, {
      id: PLUGIN_NAME,
      label: { en: 'Cache Predict', zh: '同前缀缓存预测' },
      defaultModel: 'primary',
      defaultEffort: 'inherit',
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `cache-predict: auxiliary-model slot unavailable (${error instanceof Error ? error.message : String(error)}); following conversation model`,
    );
    return undefined;
  }
}

/**
 * Subscribe to DSH session lifecycle events to abort stale predictions and track turn usage.
 * Matches DSH 0.4 `'session/event'(session, event)` and `'session/disposed'(session)` signatures.
 */
export function attachSessionLifecycle(ctx, ledger) {
  if (typeof ctx.on !== 'function') return () => {};
  const disposers = [];

  const offSessionEvent = ctx.on('session/event', (session, event) => {
    const id = typeof session === 'string' ? session : (session?.id ?? event?.sessionId);
    if (!id) return;
    const type = event?.type ?? event?.kind;
    if (type === 'turn/start' || type === 'turn-start' || type === 'user/message' || type === 'user-message') {
      ledger.bumpGeneration(id);
    } else if (type === 'assistant/message' || type === 'turn/end' || type === 'turn-end' || type === 'usage') {
      const usage = event?.data?.usage ?? event?.usage;
      if (usage) ledger.recordTurnUsage(id, usage);
    } else if (type === 'session/disposed' || type === 'disposed') {
      ledger.clearSession(id);
    }
  });
  if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent);

  const offDisposed = ctx.on('session/disposed', (session) => {
    const id = typeof session === 'string' ? session : session?.id;
    if (id) ledger.clearSession(id);
  });
  if (typeof offDisposed === 'function') disposers.push(offDisposed);

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
  };
}

async function boot(ctx, resolved, ledger) {
  const auxSlot = await loadAuxiliarySlot(ctx);
  ctx.effect(
    () =>
      registerRoutes(ctx, {
        config: resolved,
        sessions: ctx.sessions,
        auxSlot,
        ledger,
        logger: ctx.logger,
      }),
    'cache-predict: routes',
  );
}

export function apply(ctx, config) {
  const resolved = resolveConfig(config);
  const ledger = createSessionLedger();
  ctx.effect(() => attachSessionLifecycle(ctx, ledger), 'cache-predict: session-lifecycle');
  void boot(ctx, resolved, ledger).catch((error) => {
    ctx.logger?.warn?.(
      `cache-predict: failed to boot host routes (${error instanceof Error ? error.message : String(error)})`,
    );
  });
}
