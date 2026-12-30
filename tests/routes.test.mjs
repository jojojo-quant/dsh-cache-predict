import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DEFAULTS } from '../src/contracts.mjs';
import { createSessionLedger } from '../src/gate.mjs';
import { createHandlers, isAllowedOrigin, isLoopbackAddress } from '../plugin/routes.mjs';
import { attachSessionLifecycle, resolveConfig } from '../plugin/index.mjs';

function makeReq({ method = 'POST', url = '/api/composer-predict', ip = '127.0.0.1', headers = {}, body = '' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.socket = { remoteAddress: ip };
  req.headers = headers;
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.chunks = [];
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = { ...headers };
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk));
    res.writableEnded = true;
    res.emit('finish');
  };
  res.destroy = () => {
    res.writableEnded = true;
  };
  res.text = () => res.chunks.join('');
  return res;
}

function makeSessions(extra = {}) {
  const map = new Map([
    [
      's1',
      {
        id: 's1',
        origin: 'user',
        requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' }, tools: [] }),
        deriveMessages: () => [
          { role: 'user', content: '帮我写测试' },
          { role: 'assistant', content: [{ type: 'text', text: '测试已经写好。' }] },
        ],
      },
    ],
    [
      'sub1',
      {
        id: 'sub1',
        origin: 'subagent',
        deriveMessages: () => [
          { role: 'user', content: 'sub' },
          { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        ],
      },
    ],
    ...Object.entries(extra),
  ]);
  return { get: (id) => map.get(id) };
}

const OWNER_PEER = { principal: { kind: 'owner' } };

test('loopback and origin helpers validate strictly', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('10.0.0.5'), false);

  assert.equal(isAllowedOrigin('http://127.0.0.1:4100', 4100), true);
  assert.equal(isAllowedOrigin('http://localhost:4100', 4100), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9999', 4100), false);
  assert.equal(isAllowedOrigin('https://evil.example', 4100), false);
});

test('routes enforce loopback, owner peer, origin, and sec-fetch-site gates', async () => {
  const handlers = createHandlers({
    ctx: {},
    config: DEFAULTS,
    sessions: makeSessions(),
    webServer: { port: 4100 },
    logger: { info() {}, warn() {} },
  });

  // Wrong method
  const r405 = makeRes();
  await handlers.handlePredict(makeReq({ method: 'GET' }), r405, OWNER_PEER);
  assert.equal(r405.statusCode, 405);

  // Non-loopback IP
  const rIp = makeRes();
  await handlers.handlePredict(makeReq({ ip: '192.168.1.9', body: { sessionId: 's1' } }), rIp, OWNER_PEER);
  assert.equal(rIp.statusCode, 403);

  // Non-owner peer
  const rPeer = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 's1' } }), rPeer, { principal: { kind: 'guest' } });
  assert.equal(rPeer.statusCode, 403);

  // Fail closed when neither peer nor connection is present
  const rNoAuth = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 's1' } }), rNoAuth, undefined);
  assert.equal(rNoAuth.statusCode, 403);
  assert.equal(rNoAuth.headers['x-composer-predict-reason'], 'no-auth-context');

  // Feedback rejects unknown sessionId with 404 before mutating ledger
  const rUnknownFb = makeRes();
  await handlers.handleFeedback(
    makeReq({ body: { sessionId: 'nonexistent-session', action: 'dismissed' } }),
    rUnknownFb,
    OWNER_PEER,
  );
  assert.equal(rUnknownFb.statusCode, 404);
  assert.equal(handlers.ledger.getStats().activeSessions, 0);

  // Cross-site header
  const rCross = makeRes();
  await handlers.handlePredict(
    makeReq({ headers: { 'sec-fetch-site': 'cross-site' }, body: { sessionId: 's1' } }),
    rCross,
    OWNER_PEER,
  );
  assert.equal(rCross.statusCode, 403);

  // Subagent session silently skipped with 204
  const rSub = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 'sub1' } }), rSub, OWNER_PEER);
  assert.equal(rSub.statusCode, 204);
  assert.equal(rSub.headers['x-composer-predict-reason'], 'subagent-session');
});

test('predict route streams NDJSON partials, caches final result, and respects feedback pause/resume', async () => {
  let calls = 0;
  const ledger = createSessionLedger();
  const handlers = createHandlers({
    ctx: {},
    config: { ...DEFAULTS, unusedStreakLimit: 2 },
    sessions: makeSessions(),
    webServer: { port: 4100 },
    logger: { info() {}, warn() {} },
    ledger,
    predictFn: async ({ onPartial }) => {
      calls += 1;
      onPartial?.('跑一下测试');
      return {
        ok: true,
        reason: null,
        hint: '跑一下全部单测',
        hints: ['跑一下全部单测', '提交这一版改动'],
        meta: { strategy: 'full-prefix', cacheHitRate: 0.96, latencyMs: 650 },
      };
    },
  });

  // 1. First request streams NDJSON partial + final
  const r1 = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 's1', stream: true } }), r1, OWNER_PEER);
  assert.equal(r1.statusCode, 200);
  assert.ok(r1.headers['content-type'].includes('application/x-ndjson'));
  const lines = r1.text().trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].type, 'partial');
  assert.equal(lines[0].hint, '跑一下测试');
  assert.equal(lines[1].type, 'final');
  assert.deepEqual(lines[1].hints, ['跑一下全部单测', '提交这一版改动']);
  assert.equal(calls, 1);

  // 2. Second request for identical turn hits memory cache without calling predictFn
  const r2 = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 's1', stream: true } }), r2, OWNER_PEER);
  assert.equal(r2.statusCode, 200);
  const body2 = JSON.parse(r2.text());
  assert.equal(body2.meta.cached, true);
  assert.equal(calls, 1);

  // 3. Feedback triggers transparent pause after unusedStreakLimit (2)
  const rf1 = makeRes();
  await handlers.handleFeedback(makeReq({ body: { sessionId: 's1', action: 'dismissed' } }), rf1, OWNER_PEER);
  assert.equal(JSON.parse(rf1.text()).paused, false);

  const rf2 = makeRes();
  await handlers.handleFeedback(makeReq({ body: { sessionId: 's1', action: 'ignored' } }), rf2, OWNER_PEER);
  assert.equal(JSON.parse(rf2.text()).paused, true);

  const rPaused = makeRes();
  await handlers.handlePredict(makeReq({ body: { sessionId: 's1' } }), rPaused, OWNER_PEER);
  assert.equal(rPaused.statusCode, 200);
  assert.equal(JSON.parse(rPaused.text()).meta.paused, true);

  // 4. Stats endpoint exposes telemetry & session paused state
  const rStats = makeRes();
  await handlers.handleStats(
    makeReq({ method: 'GET', url: '/api/composer-predict/stats?sessionId=s1' }),
    rStats,
    OWNER_PEER,
  );
  const stats = JSON.parse(rStats.text());
  assert.equal(stats.fullPrefixCount, 1);
  assert.equal(stats.memoryCacheHits, 1);
  assert.equal(stats.session.paused, true);

  // 5. Resume unpauses cleanly
  const rfResume = makeRes();
  await handlers.handleFeedback(makeReq({ body: { sessionId: 's1', action: 'resume' } }), rfResume, OWNER_PEER);
  assert.equal(JSON.parse(rfResume.text()).paused, false);
});

test('resolveConfig wraps volatile getters live and rejects half-configured route', () => {
  let enabled = true;
  const resolved = resolveConfig({
    enabled: { get: () => enabled },
    provider: '',
    model: '',
  });
  assert.equal(resolved.enabled, true);
  enabled = false;
  assert.equal(resolved.enabled, false);

  assert.throws(
    () => resolveConfig({ provider: 'openai', model: '' }),
    /must be configured together/,
  );
});

test('attachSessionLifecycle handles DSH 0.4 Session objects and assistant/message usage events', () => {
  const listeners = new Map();
  const mockCtx = {
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  const ledger = createSessionLedger();
  const dispose = attachSessionLifecycle(mockCtx, ledger);

  const ctrl = new AbortController();
  ledger.registerController('s-live', ctrl);
  listeners.get('session/event')({ id: 's-live' }, { type: 'turn/start', data: { turn: 2 } });
  assert.equal(ctrl.signal.aborted, true);

  listeners.get('session/event')(
    { id: 's-live' },
    { type: 'assistant/message', data: { usage: { cacheReadTokens: 8000, inputTokens: 2000 } } },
  );
  assert.equal(ledger.getLastTurnUsage('s-live')?.cacheReadTokens, 8000);

  listeners.get('session/disposed')({ id: 's-live' });
  assert.equal(ledger.getLastTurnUsage('s-live'), null);
  dispose();
});
