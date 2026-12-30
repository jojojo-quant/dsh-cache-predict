/**
 * Dual-engine composer prediction executor for DeepSeek Harness (Web & Desktop).
 *
 * Engine A — Full-Prefix Prompt Cache Fork (default when sharing the active session's model):
 *   Replays `session.deriveMessages()`, `session.requestHeader().tools`, `session.toolHistory()`,
 *   and `session.id` verbatim, appending ONLY one final user instruction message (NEVER `options.system`,
 *   NEVER `options.stop`), and inheriting parent `reasoningEffort` when `config.reasoningEffort === 'inherit'`.
 *
 * Engine B — Compact Fallback:
 *   Used when pinned to a separate auxiliary model, when `contextStrategy === 'compact'`,
 *   or when guardrails bypass/recover from full-prefix (server-side remote tools, local single-slot
 *   server, context window budget exceeded, or provider replay rejection).
 */

import { clampInt, DEFAULTS, MAX_CANDIDATES, MAX_HINT_CHARS, PLUGIN_NAME } from './contracts.mjs';
import { buildCompactTranscript, extractLastUserText, hasPredictableTurn } from './compact.mjs';
import {
  estimatePrefixTokens,
  fitsContextWindow,
  hasServerSideTools,
  isLocalSingleSlotProvider,
} from './gate.mjs';
import { createStreamLineParser } from './parser.mjs';
import {
  buildCompactSystemPrompt,
  buildCompactUserMessage,
  buildFullPrefixInstruction,
} from './prompt.mjs';

const NON_THINKING_EFFORTS = new Set(['off', 'none', 'disabled', '0', 'false']);

/**
 * Compute prompt cache hit ratio from DSH TokenUsage.
 * Aligned with DSH `dsh-llm-deepseek` & `dsh-llm-pi-ai` accounting:
 * `inputTokens` is non-cached input; total prompt = inputTokens + cacheReadTokens + cacheWriteTokens.
 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const cacheReadTokens = Math.max(0, Number(usage.cacheReadTokens) || 0);
  const cacheWriteTokens = Math.max(0, Number(usage.cacheWriteTokens) || 0);
  const inputTokens = Math.max(0, Number(usage.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(usage.outputTokens) || 0);

  const denom = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate = denom > 0
    ? Math.min(1, Math.round((cacheReadTokens / denom) * 1000) / 1000)
    : null;

  return {
    cacheReadTokens,
    inputTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate,
  };
}

/**
 * Resolve target route, strategy, and effort policy from:
 * 1) Explicit plugin config override (`config.provider` + `config.model`)
 * 2) DSH 0.4 `AuxiliaryModel` bound slot selection (`auxSelection`)
 * 3) Active session route (`sessionHeader.config`)
 */
export function resolvePredictionPlan({ sessionHeader, auxSelection, config }) {
  const sessionRoute = sessionHeader?.config;
  const customProvider = typeof config?.provider === 'string' ? config.provider.trim() : '';
  const customModel = typeof config?.model === 'string' ? config.model.trim() : '';

  if (Boolean(customProvider) !== Boolean(customModel)) {
    return {
      ok: false,
      reason: 'invalid-custom-route',
      message: 'provider and model must be configured together',
    };
  }

  let provider;
  let model;
  let auxConfigure = null;
  let auxRequestedEffort;

  if (customProvider && customModel) {
    provider = customProvider;
    model = customModel;
  } else if (auxSelection?.route?.provider && auxSelection?.route?.model) {
    provider = auxSelection.route.provider;
    model = auxSelection.route.model;
    auxConfigure = typeof auxSelection.configure === 'function' ? auxSelection.configure : null;
    auxRequestedEffort = auxSelection.requestedEffort;
  } else if (sessionRoute?.provider && sessionRoute?.model) {
    provider = sessionRoute.provider;
    model = sessionRoute.model;
  } else {
    return { ok: false, reason: 'no-route' };
  }

  const sameRoute = Boolean(
    sessionRoute && sessionRoute.provider === provider && sessionRoute.model === model,
  );

  const strategySetting = config?.contextStrategy ?? DEFAULTS.contextStrategy;
  let strategy;
  if (strategySetting === 'compact') {
    strategy = 'compact';
  } else if (strategySetting === 'full-prefix') {
    strategy = 'full-prefix';
  } else {
    // 'auto': full-prefix KV cache fork when sharing the active conversation model,
    // compact transcript when pinned to a distinct auxiliary model.
    strategy = sameRoute ? 'full-prefix' : 'compact';
  }

  return {
    ok: true,
    provider,
    model,
    sameRoute,
    strategy,
    inheritedEffort: sessionRoute?.reasoningEffort,
    auxConfigure,
    auxRequestedEffort,
  };
}

function isThinkingEffortActive(effort, modelInfo) {
  if (typeof effort === 'string' && effort.length > 0) {
    return !NON_THINKING_EFFORTS.has(effort.toLowerCase());
  }
  if (modelInfo?.reasoning && modelInfo.reasoning.alwaysOn === true) return true;
  return false;
}

/**
 * Select concrete `reasoningEffort` AND `maxTokens` inside `prepareCall`'s `configure` callback.
 * CRITICAL DSH 0.4 invariant: `PreparedLlmCall.stream(options)` enforces `callConfigEquals(options, call.config)`
 * and throws `INVALID_PREPARED_CALL` if `maxTokens` or `reasoningEffort` is altered after `prepareCall`.
 */
function buildConfigureCall({
  config,
  plan,
  strategy,
  maxOutputTokens,
  thinkingMaxOutputTokens,
  onModelInfo,
}) {
  return (controls, modelInfo) => {
    onModelInfo?.(modelInfo);
    const efforts = Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [];
    let nextControls = controls;

    // 1. Respect an explicit per-task reasoningEffort chosen in DSH 0.4 Auxiliary Model settings.
    if (plan.auxConfigure && plan.auxRequestedEffort !== undefined) {
      nextControls = plan.auxConfigure(controls, modelInfo);
    } else if (
      strategy === 'full-prefix' &&
      config.reasoningEffort === 'inherit' &&
      plan.sameRoute &&
      plan.inheritedEffort !== undefined
    ) {
      // 2. For full-prefix with 'inherit', match parent session reasoningEffort verbatim so KV prefix stays identical.
      if (efforts.some((e) => e.id === plan.inheritedEffort)) {
        nextControls = { ...controls, reasoningEffort: plan.inheritedEffort };
      }
    } else if (efforts.length > 0 && typeof efforts[0]?.id === 'string') {
      // 3. Otherwise (lowest effort or compact mode), pick the model's lowest supported effort if declared.
      nextControls = { ...controls, reasoningEffort: efforts[0].id };
    } else if (plan.auxConfigure) {
      nextControls = plan.auxConfigure(controls, modelInfo);
    }

    const thinkingActive = isThinkingEffortActive(nextControls?.reasoningEffort, modelInfo);
    const effectiveMaxTokens = thinkingActive ? thinkingMaxOutputTokens : maxOutputTokens;
    return { ...nextControls, maxTokens: effectiveMaxTokens };
  };
}

function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  if (!error) return false;
  return error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'CACHE_PREDICT_TIMEOUT';
}

async function runSingleAttempt({
  ctx,
  session,
  sessionHeader,
  derivedMessages,
  plan,
  strategy,
  config,
  locale,
  exclude,
  lastUserText,
  onPartial,
  signal,
  now,
}) {
  const startedAt = now();
  const candidateCount = clampInt(config.candidateCount, 1, MAX_CANDIDATES, DEFAULTS.candidateCount);
  const maxHintChars = clampInt(config.maxHintChars, 20, MAX_HINT_CHARS, DEFAULTS.maxHintChars);
  const maxOutputTokens = clampInt(config.maxOutputTokens, 32, 2048, DEFAULTS.maxOutputTokens);
  const thinkingMaxOutputTokens = clampInt(
    config.thinkingMaxOutputTokens,
    maxOutputTokens,
    8192,
    DEFAULTS.thinkingMaxOutputTokens,
  );

  // Pre-call guardrails for Engine A:
  // 1) Server-side provider-executed tools are ALWAYS downgraded to tool-free compact,
  //    even if contextStrategy is explicitly 'full-prefix', to prevent prompt-injected
  //    remote tool execution.
  // 2) Single-slot local inference engines downgrade in 'auto' mode to avoid KV eviction.
  let effectiveStrategy = strategy;
  let fallbackReason = null;

  if (effectiveStrategy === 'full-prefix' && hasServerSideTools(sessionHeader?.tools)) {
    effectiveStrategy = 'compact';
    fallbackReason = 'server-side-tools';
  } else if (effectiveStrategy === 'full-prefix' && config.contextStrategy === 'auto') {
    if (isLocalSingleSlotProvider(plan.provider, null)) {
      effectiveStrategy = 'compact';
      fallbackReason = 'local-single-slot-provider';
    }
  }

  let observedModelInfo = null;
  let call = await ctx.llm.prepareCall(
    {
      provider: plan.provider,
      model: plan.model,
      maxTokens: maxOutputTokens,
    },
    signal,
    buildConfigureCall({
      config,
      plan,
      strategy: effectiveStrategy,
      maxOutputTokens,
      thinkingMaxOutputTokens,
      onModelInfo: (info) => {
        observedModelInfo = info;
      },
    }),
  );

  const contextWindow = call?.context?.contextWindow ?? observedModelInfo?.context?.contextWindow ?? null;
  let estimatedPrefixTokens = null;

  if (effectiveStrategy === 'full-prefix' && config.contextStrategy === 'auto') {
    if (isLocalSingleSlotProvider(plan.provider, observedModelInfo)) {
      effectiveStrategy = 'compact';
      fallbackReason = 'local-single-slot-provider';
    } else if (contextWindow !== null) {
      estimatedPrefixTokens = estimatePrefixTokens(derivedMessages, sessionHeader?.tools);
      const outputReserve = Math.max(thinkingMaxOutputTokens, maxOutputTokens) + 256;
      if (!fitsContextWindow(estimatedPrefixTokens, contextWindow, outputReserve)) {
        effectiveStrategy = 'compact';
        fallbackReason = 'exceeds-context-window';
      }
    }

    // If post-inspection downgraded from full-prefix to compact, re-prepare so compact uses
    // lowest reasoningEffort and compact maxOutputTokens while keeping call.config intact.
    if (effectiveStrategy === 'compact') {
      call = await ctx.llm.prepareCall(
        {
          provider: plan.provider,
          model: plan.model,
          maxTokens: maxOutputTokens,
        },
        signal,
        buildConfigureCall({
          config,
          plan,
          strategy: 'compact',
          maxOutputTokens,
          thinkingMaxOutputTokens,
          onModelInfo: (info) => {
            observedModelInfo = info;
          },
        }),
      );
    }
  }

  const finalEffort = call?.config?.reasoningEffort;

  const streamController = new AbortController();
  const onParentAbort = () => streamController.abort(signal.reason);
  if (signal.aborted) streamController.abort(signal.reason);
  else signal.addEventListener('abort', onParentAbort, { once: true });

  const promptOpts = { candidateCount, maxHintChars, locale, exclude };
  let options;

  if (effectiveStrategy === 'full-prefix') {
    // Engine A: byte-identical KV prefix!
    // - `derivedMessages` already begins with the session's exact system message.
    // - NEVER set `options.system`, NEVER set `options.stop`, NEVER mutate `call.config` scalars.
    const tools = sessionHeader?.tools;
    const toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined;
    options = {
      ...call.config,
      messages: [
        ...derivedMessages,
        {
          role: 'user',
          content: [{ type: 'text', text: buildFullPrefixInstruction(promptOpts) }],
        },
      ],
      ...(tools !== undefined ? { tools: [...tools] } : {}),
      ...(toolHistory !== undefined ? { toolHistory } : {}),
      sessionId: session.id,
      purpose: PLUGIN_NAME,
      signal: streamController.signal,
    };
  } else {
    // Engine B: standalone compact recent-turn transcript (no tools, no full history).
    const transcript = buildCompactTranscript(derivedMessages);
    if (!transcript) {
      signal.removeEventListener('abort', onParentAbort);
      return {
        ok: false,
        reason: 'empty-context',
        hint: '',
        hints: [],
        meta: {
          strategy: 'compact',
          fallbackReason,
          provider: plan.provider,
          model: plan.model,
          latencyMs: now() - startedAt,
          usage: null,
          cacheHitRate: null,
        },
      };
    }
    options = {
      ...call.config,
      system: buildCompactSystemPrompt(promptOpts),
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: buildCompactUserMessage(transcript) }],
        },
      ],
      sessionId: session.id,
      purpose: PLUGIN_NAME,
      signal: streamController.signal,
    };
  }

  const parser = createStreamLineParser({
    candidateCount,
    maxHintChars,
    lastUserText,
    exclude,
    onPartial,
  });

  let usage = null;
  let finish = null;
  let toolCallDetected = false;
  let earlyStopped = false;

  try {
    for await (const chunk of call.stream(options)) {
      if (signal.aborted) {
        throw Object.assign(new Error('prediction aborted'), { name: 'AbortError' });
      }
      if (!chunk || typeof chunk !== 'object') continue;
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text === 'string' && chunk.text.length > 0) {
            const { shouldStop } = parser.push(chunk.text);
            if (shouldStop) {
              earlyStopped = true;
              streamController.abort(new Error('early-stop'));
            }
          }
          break;
        case 'block-start':
          if (chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call') {
            toolCallDetected = true;
            streamController.abort(new Error('tool-call-blocked'));
          }
          break;
        case 'tool-call-delta':
          toolCallDetected = true;
          streamController.abort(new Error('tool-call-blocked'));
          break;
        case 'block-end':
          if (chunk.block?.type === 'tool-call') {
            toolCallDetected = true;
            streamController.abort(new Error('tool-call-blocked'));
          }
          break;
        case 'usage':
          if (chunk.usage) usage = chunk.usage;
          break;
        case 'finish':
          finish = chunk.reason ?? finish;
          break;
        default:
          break;
      }
      if (toolCallDetected || earlyStopped) break;
    }
  } catch (error) {
    if (!toolCallDetected && !earlyStopped) {
      if (isAbortError(error, signal)) {
        throw Object.assign(new Error(error?.message || 'prediction aborted'), { name: 'AbortError' });
      }
      error.effectiveStrategy = effectiveStrategy;
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }

  const latencyMs = Math.max(0, now() - startedAt);
  const normalizedUsage = normalizeUsage(usage);
  const meta = {
    strategy: effectiveStrategy,
    fallbackReason,
    provider: plan.provider,
    model: plan.model,
    reasoningEffort: finalEffort ?? null,
    estimatedPrefixTokens,
    contextWindow,
    latencyMs,
    usage: normalizedUsage,
    cacheHitRate: normalizedUsage?.cacheHitRate ?? null,
    earlyStopped,
  };

  if (toolCallDetected || finish?.kind === 'tool-calls') {
    return {
      ok: false,
      reason: 'model-called-tool',
      hint: '',
      hints: [],
      meta,
    };
  }

  if (!earlyStopped && finish?.kind === 'aborted') {
    throw Object.assign(new Error(finish.failure?.message || 'aborted'), { name: 'AbortError' });
  }

  if (!earlyStopped && finish?.kind === 'error') {
    const err = new Error(finish.failure?.message || 'LLM error');
    err.code = finish.failure?.code || 'LLM_ERROR';
    err.effectiveStrategy = effectiveStrategy;
    throw err;
  }

  const hints = parser.finish();
  if (hints.length === 0) {
    return {
      ok: false,
      reason: 'empty',
      hint: '',
      hints: [],
      meta,
    };
  }

  return {
    ok: true,
    reason: null,
    hint: hints[0],
    hints,
    meta,
  };
}

/**
 * Predict the next 1..3 user composer messages for a live DSH session.
 * Automatically falls back once from full-prefix to compact in 'auto' mode if the provider
 * rejects the full prefix (e.g. unsupported replay/image/context constraint).
 */
export async function predictNextPrompt({
  ctx,
  session,
  config,
  auxSlot,
  locale,
  exclude = [],
  onPartial,
  signal,
  now = Date.now,
}) {
  const sessionHeader = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined;
  const derivedMessages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];

  if (!hasPredictableTurn(derivedMessages)) {
    return { ok: false, reason: 'no-predictable-turn', hint: '', hints: [], meta: null };
  }

  const timeoutMs = clampInt(config?.timeoutMs, 1000, 120_000, DEFAULTS.timeoutMs);
  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) timeoutController.abort(signal.reason);
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timeoutController.abort(
      Object.assign(new Error('cache-predict timeout'), {
        name: 'AbortError',
        code: 'CACHE_PREDICT_TIMEOUT',
      }),
    );
  }, timeoutMs);
  timer.unref?.();

  try {
    let auxSelection = null;
    if (auxSlot && typeof auxSlot.resolve === 'function' && !config?.provider && !config?.model) {
      const primary = sessionHeader?.config?.provider && sessionHeader?.config?.model
        ? { provider: sessionHeader.config.provider, model: sessionHeader.config.model }
        : undefined;
      try {
        auxSelection = await auxSlot.resolve(primary, timeoutController.signal);
      } catch (error) {
        if (isAbortError(error, timeoutController.signal)) {
          return { ok: false, reason: 'aborted', hint: '', hints: [], meta: null };
        }
        if (config?.debug) {
          ctx.logger?.warn?.(
            `cache-predict: auxiliary slot resolve failed (${error instanceof Error ? error.message : String(error)}); falling back to session route`,
          );
        }
      }
    }

    const plan = resolvePredictionPlan({ sessionHeader, auxSelection, config });
    if (!plan.ok) {
      return { ok: false, reason: plan.reason, message: plan.message, hint: '', hints: [], meta: null };
    }

    const lastUserText = extractLastUserText(derivedMessages);
    const effectiveLocale = locale ?? (config?.locale === 'zh' || config?.locale === 'en' ? config.locale : 'auto');

    try {
      return await runSingleAttempt({
        ctx,
        session,
        sessionHeader,
        derivedMessages,
        plan,
        strategy: plan.strategy,
        config,
        locale: effectiveLocale,
        exclude,
        lastUserText,
        onPartial,
        signal: timeoutController.signal,
        now,
      });
    } catch (error) {
      if (isAbortError(error, timeoutController.signal)) {
        return { ok: false, reason: 'aborted', hint: '', hints: [], meta: null };
      }

      // Single auto-fallback from full-prefix to compact on provider error.
      if (
        plan.strategy === 'full-prefix' &&
        config?.contextStrategy === 'auto' &&
        error?.effectiveStrategy !== 'compact'
      ) {
        if (config?.debug) {
          ctx.logger?.warn?.(
            `cache-predict: full-prefix failed (${error instanceof Error ? error.message : String(error)}); retrying with compact`,
          );
        }
        try {
          const fallbackRes = await runSingleAttempt({
            ctx,
            session,
            sessionHeader,
            derivedMessages,
            plan,
            strategy: 'compact',
            config,
            locale: effectiveLocale,
            exclude,
            lastUserText,
            onPartial,
            signal: timeoutController.signal,
            now,
          });
          if (fallbackRes.meta) {
            fallbackRes.meta.fallbackReason = fallbackRes.meta.fallbackReason ?? 'full-prefix-error-fallback';
          }
          return fallbackRes;
        } catch (fallbackError) {
          if (isAbortError(fallbackError, timeoutController.signal)) {
            return { ok: false, reason: 'aborted', hint: '', hints: [], meta: null };
          }
          throw fallbackError;
        }
      }

      throw error;
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
