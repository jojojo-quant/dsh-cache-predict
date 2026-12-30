import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/contracts.mjs';
import { normalizeUsage, predictNextPrompt, resolvePredictionPlan } from '../src/predictor.mjs';

function makeMockSession(overrides = {}) {
  const derivedMessages = overrides.derivedMessages ?? [
    { role: 'system', content: [{ type: 'text', text: 'You are DeepSeek Harness.' }] },
    { role: 'user', content: [{ type: 'text', text: '请帮我重构 parser.mjs' }] },
    {
      role: 'assistant',
      source: { replayState: { signature: 'sig-abc-123' } },
      content: [
        { type: 'thinking', thinking: 'Let me check parser.mjs carefully.' },
        { type: 'text', text: '我已经重构完 parser.mjs，把流式解析和过滤逻辑拆干净了。' },
      ],
    },
  ];
  const header = overrides.header ?? {
    config: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    tools: [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object' } }],
  };
  const toolHistory = overrides.toolHistory ?? [{ callId: 'c1', name: 'read_file', ok: true }];
  return {
    id: overrides.id ?? 'sess-prefix-1',
    requestHeader: () => header,
    deriveMessages: () => derivedMessages,
    toolHistory: () => toolHistory,
  };
}

function makeMockCtx({ chunks, modelInfo, onPrepare, onStream }) {
  return {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      async prepareCall(controls, signal, configure) {
        const info = modelInfo ?? {
          context: { contextWindow: 128_000 },
          reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] },
        };
        const { provider, model, ...rest } = controls;
        const configured = typeof configure === 'function'
          ? { ...configure(rest, info), provider, model }
          : controls;
        const frozenConfig = Object.freeze({ ...configured });
        onPrepare?.(frozenConfig, info);
        return {
          config: frozenConfig,
          context: info.context,
          async *stream(options) {
            // Enforce DSH 0.4 `LlmRuntime.prepareCall` -> `callConfigEquals` invariant!
            for (const key of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop']) {
              if (options[key] !== frozenConfig[key]) {
                const err = new Error(`prepared LLM call config changed before adapter dispatch (${key}: ${options[key]} !== ${frozenConfig[key]})`);
                err.code = 'INVALID_PREPARED_CALL';
                throw err;
              }
            }
            onStream?.(options);
            const list = typeof chunks === 'function' ? chunks(options) : chunks;
            for (const item of list) {
              if (item instanceof Error) throw item;
              yield item;
            }
          },
        };
      },
    },
  };
}

test('normalizeUsage calculates prompt cache hit rate', () => {
  const u = normalizeUsage({ cacheReadTokens: 19600, inputTokens: 400, cacheWriteTokens: 0, outputTokens: 45 });
  assert.equal(u.cacheHitRate, 0.98);
  assert.equal(normalizeUsage(null), null);
});

test('resolvePredictionPlan selects full-prefix on same route and compact on cross-model route', () => {
  const header = { config: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' } };

  const same = resolvePredictionPlan({ sessionHeader: header, config: DEFAULTS });
  assert.equal(same.ok, true);
  assert.equal(same.strategy, 'full-prefix');
  assert.equal(same.sameRoute, true);

  const auxDiff = resolvePredictionPlan({
    sessionHeader: header,
    auxSelection: { route: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    config: DEFAULTS,
  });
  assert.equal(auxDiff.ok, true);
  assert.equal(auxDiff.strategy, 'compact');
  assert.equal(auxDiff.sameRoute, false);

  const invalid = resolvePredictionPlan({
    sessionHeader: header,
    config: { ...DEFAULTS, provider: 'openai', model: '' },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid-custom-route');
});

test('Engine A preserves byte-identical prefix, tools, toolHistory, sessionId, reasoningEffort and omits options.system & options.stop', async () => {
  const session = makeMockSession();
  const captured = {};
  const partials = [];

  const ctx = makeMockCtx({
    onStream: (opts) => {
      captured.options = opts;
    },
    chunks: [
      { type: 'text-delta', text: '跑一下' },
      { type: 'text-delta', text: ' parser 单测看看\n' },
      { type: 'text-delta', text: '把过滤边界再补两个用例\n' },
      { type: 'usage', usage: { cacheReadTokens: 19600, inputTokens: 400, cacheWriteTokens: 0, outputTokens: 32 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  });

  const result = await predictNextPrompt({
    ctx,
    session,
    config: { ...DEFAULTS, reasoningEffort: 'inherit' },
    onPartial: (p) => partials.push(p),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.hints, ['跑一下 parser 单测看看', '把过滤边界再补两个用例']);
  assert.equal(result.meta.strategy, 'full-prefix');
  assert.equal(result.meta.cacheHitRate, 0.98);
  assert.equal(partials.includes('跑一下 parser 单测看看'), true);

  // Prefix cache invariants!
  const opts = captured.options;
  assert.equal('system' in opts, false, 'options.system must NEVER be set in full-prefix mode');
  assert.equal('stop' in opts, false, 'options.stop must NEVER be set (unsupported in llm-pi-ai)');
  assert.deepEqual(opts.messages.slice(0, -1), session.deriveMessages());
  assert.equal(opts.messages[opts.messages.length - 1].role, 'user');
  assert.deepEqual(opts.tools, session.requestHeader().tools);
  assert.deepEqual(opts.toolHistory, session.toolHistory());
  assert.equal(opts.sessionId, session.id);
  assert.equal(opts.purpose, 'cache-predict');
  assert.equal(opts.reasoningEffort, 'high');
  assert.equal(opts.maxTokens, DEFAULTS.thinkingMaxOutputTokens);
});

test('DeepSeek max reasoning effort sets thinkingMaxOutputTokens inside prepareCall without triggering INVALID_PREPARED_CALL', async () => {
  const session = makeMockSession({
    header: {
      config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
      tools: [{ name: 'bash', description: 'Run command', inputSchema: { type: 'object' } }],
    },
  });
  let preparedConfig = null;
  let streamOpts = null;
  const ctx = makeMockCtx({
    onPrepare: (cfg) => { preparedConfig = cfg; },
    onStream: (opts) => { streamOpts = opts; },
    chunks: [
      { type: 'text-delta', text: '把结果导出成 JSON 给我\n' },
      { type: 'usage', usage: { cacheReadTokens: 140_000, inputTokens: 1_200, cacheWriteTokens: 0, outputTokens: 180 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  });

  const result = await predictNextPrompt({ ctx, session, config: DEFAULTS });
  assert.equal(result.ok, true);
  assert.equal(result.meta.strategy, 'full-prefix');
  assert.equal(result.meta.fallbackReason, null);
  assert.equal(result.meta.cacheHitRate, 0.992);
  assert.equal(preparedConfig.reasoningEffort, 'max');
  assert.equal(preparedConfig.maxTokens, DEFAULTS.thinkingMaxOutputTokens);
  assert.equal(streamOpts.maxTokens, preparedConfig.maxTokens);
});

test('reasoningEffort=lowest downgrades effort and keeps standard maxOutputTokens', async () => {
  const session = makeMockSession();
  let capturedOptions = null;
  const ctx = makeMockCtx({
    onStream: (opts) => {
      capturedOptions = opts;
    },
    chunks: [
      { type: 'text-delta', text: '跑一下全部单测\n' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  });

  const result = await predictNextPrompt({
    ctx,
    session,
    config: { ...DEFAULTS, reasoningEffort: 'lowest' },
  });

  assert.equal(result.ok, true);
  assert.equal(capturedOptions.reasoningEffort, 'off');
  assert.equal(capturedOptions.maxTokens, DEFAULTS.maxOutputTokens);
});

test('tool-call stream chunk aborts immediately and rejects prediction', async () => {
  const session = makeMockSession();
  let streamSignal = null;
  const ctx = makeMockCtx({
    onStream: (opts) => {
      streamSignal = opts.signal;
    },
    chunks: [
      { type: 'block-start', blockType: 'tool-call' },
      { type: 'tool-call-delta', delta: '{"path":"a.txt"}' },
    ],
  });

  const result = await predictNextPrompt({ ctx, session, config: DEFAULTS });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'model-called-tool');
  assert.equal(streamSignal.aborted, true);
});

test('auto mode proactively bypasses full-prefix for local single-slot servers and server-side tools', async () => {
  // 1. Ollama local server -> compact
  const ollamaSession = makeMockSession({
    header: { config: { provider: 'ollama', model: 'qwen3:32b' }, tools: [] },
  });
  let seenOptions = null;
  const ctx1 = makeMockCtx({
    onStream: (opts) => {
      seenOptions = opts;
    },
    chunks: [
      { type: 'text-delta', text: '帮我跑一下测试\n' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  });
  const res1 = await predictNextPrompt({ ctx: ctx1, session: ollamaSession, config: DEFAULTS });
  assert.equal(res1.ok, true);
  assert.equal(res1.meta.strategy, 'compact');
  assert.equal(res1.meta.fallbackReason, 'local-single-slot-provider');
  assert.equal('tools' in seenOptions, false);

  // 2. Server-side tool -> compact (enforced even when contextStrategy is explicitly 'full-prefix')
  const serverToolSession = makeMockSession({
    header: {
      config: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    },
  });
  const res2 = await predictNextPrompt({
    ctx: ctx1,
    session: serverToolSession,
    config: { ...DEFAULTS, contextStrategy: 'full-prefix' },
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.meta.strategy, 'compact');
  assert.equal(res2.meta.fallbackReason, 'server-side-tools');
});

test('auto mode falls back once to compact if full-prefix throws a provider error', async () => {
  const session = makeMockSession();
  let calls = 0;
  const ctx = makeMockCtx({
    chunks: (opts) => {
      calls += 1;
      if (calls === 1) {
        assert.equal('system' in opts, false);
        return [new Error('replayState mismatch')];
      }
      assert.equal(typeof opts.system, 'string');
      return [
        { type: 'text-delta', text: '查看刚才修改的文件 diff\n' },
        { type: 'finish', reason: { kind: 'stop' } },
      ];
    },
  });

  const result = await predictNextPrompt({ ctx, session, config: DEFAULTS });
  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.hint, '查看刚才修改的文件 diff');
  assert.equal(result.meta.strategy, 'compact');
  assert.equal(result.meta.fallbackReason, 'full-prefix-error-fallback');
});
