import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTurnFingerprint,
  createSessionLedger,
  estimatePrefixTokens,
  fitsContextWindow,
  hasServerSideTools,
  isLocalSingleSlotProvider,
  isSubagentOrSideSession,
} from '../src/gate.mjs';
import { buildCompactTranscript, cleanMessageText, hasPredictableTurn, truncateHeadTail } from '../src/compact.mjs';

test('isSubagentOrSideSession detects subagent and side sessions', () => {
  assert.equal(isSubagentOrSideSession({ id: 's1', origin: 'user' }), false);
  assert.equal(isSubagentOrSideSession({ id: 's2', origin: 'subagent' }), true);
  assert.equal(isSubagentOrSideSession({ id: 's3', meta: { origin: 'side' } }), true);
  assert.equal(isSubagentOrSideSession({ id: 's4', isSubagent: true }), true);
});

test('isLocalSingleSlotProvider flags single-slot local servers without blocking cloud providers', () => {
  assert.equal(isLocalSingleSlotProvider('ollama', null), true);
  assert.equal(isLocalSingleSlotProvider('LMStudio', null), true);
  assert.equal(isLocalSingleSlotProvider('custom', { adapter: 'llama.cpp' }), true);
  assert.equal(isLocalSingleSlotProvider('deepseek-official', null), false);
  assert.equal(isLocalSingleSlotProvider('openai-compatible', null), false);
});

test('hasServerSideTools distinguishes provider-executed server tools from normal DSH function tools', () => {
  assert.equal(hasServerSideTools([]), false);
  assert.equal(
    hasServerSideTools([{ name: 'search_web', description: 'local tool', inputSchema: {} }]),
    false,
  );
  assert.equal(
    hasServerSideTools([{ type: 'web_search_20250305', name: 'web_search' }]),
    true,
  );
  assert.equal(
    hasServerSideTools([{ name: 'built_in', serverExecuted: true }]),
    true,
  );
});

test('estimatePrefixTokens and fitsContextWindow enforce 92% budget including DSH 0.4 reasoning & tool blocks', () => {
  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'System prompt '.repeat(100) }] },
    { role: 'user', content: [{ type: 'text', text: '帮我分析一下代码结构' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'Reasoning trace '.repeat(60) }] },
    { role: 'tool', content: [{ type: 'text', text: 'Tool output '.repeat(60) }] },
  ];
  const est = estimatePrefixTokens(msgs, [{ name: 'read_file', description: 'read' }]);
  assert.ok(est > 600);
  assert.equal(fitsContextWindow(est, 128_000, 1024), true);
  assert.equal(fitsContextWindow(118_000, 128_000, 1024), false);
  assert.equal(fitsContextWindow(999_999, null, 1024), true);
});

test('compact helpers compress code blocks, truncate head+tail safely, and validate turns', () => {
  assert.equal(hasPredictableTurn([]), false);
  assert.equal(hasPredictableTurn([{ role: 'user', content: 'hi' }]), false);
  assert.equal(
    hasPredictableTurn([
      { role: 'user', content: 'fix bug' },
      { role: 'assistant', content: [{ type: 'text', text: 'Fixed it.' }] },
    ]),
    true,
  );

  const surrogateStr = '🚀'.repeat(40);
  const truncated = truncateHeadTail(surrogateStr, 30);
  assert.equal(truncated.includes('\uFFFD'), false);

  const transcript = buildCompactTranscript([
    { role: 'user', content: 'Look at this:\n```js\nconst a = 1;\nconst b = 2;\n```' },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', name: 'read_file', arguments: '{}' },
        { type: 'text', text: 'Done updating parser.' },
      ],
    },
  ]);
  assert.ok(transcript.includes('[code block]'));
  assert.ok(transcript.includes('[Tools used: read_file]'));
  assert.ok(transcript.includes('Done updating parser.'));

  // Pathological multi-hundred-KB unclosed code fence input must stay bounded and fast
  const hugeLog = '```log\n'.repeat(20_000) + 'final error line';
  const t0 = Date.now();
  const cleaned = cleanMessageText(hugeLog);
  assert.ok(Date.now() - t0 < 500, 'cleanMessageText should stay fast on huge pathological input');
  assert.ok(cleaned.length <= 65_600);
});

test('createSessionLedger handles concurrency, generation cancellation, backoff, cache, and stats', () => {
  const ledger = createSessionLedger();

  assert.equal(ledger.begin('s1', { enabled: false }).reason, 'disabled');

  const g1 = ledger.begin('s1', { now: 1000, cooldownMs: 5000 });
  assert.equal(g1.ok, true);
  assert.equal(ledger.begin('s1', { now: 1100 }).reason, 'in-flight');

  const ctrl = new AbortController();
  ledger.registerController('s1', ctrl);
  const genAfterBump = ledger.bumpGeneration('s1');
  assert.equal(ctrl.signal.aborted, true);
  assert.equal(ledger.isCurrentGeneration('s1', g1.generation), false);
  assert.equal(ledger.isCurrentGeneration('s1', genAfterBump), true);

  ledger.end('s1', 2000);
  assert.equal(ledger.begin('s1', { now: 3000, cooldownMs: 5000 }).reason, 'cooldown');
  assert.equal(ledger.begin('s1', { now: 3000, cooldownMs: 5000, forceRefresh: true }).ok, true);
  ledger.end('s1', 3500);

  // Transparent unused-streak auto-backoff
  assert.equal(ledger.recordFeedback('s1', 'dismissed', 2).paused, false);
  assert.equal(ledger.recordFeedback('s1', 'ignored', 2).paused, true);
  assert.equal(ledger.begin('s1', { now: 10_000, unusedStreakLimit: 2 }).reason, 'paused');

  // Resume resets paused state
  assert.equal(ledger.recordFeedback('s1', 'resume', 2).paused, false);
  assert.equal(ledger.begin('s1', { now: 10_000, unusedStreakLimit: 2 }).ok, true);
  ledger.end('s1', 10_500);

  // Turn fingerprint & cache
  const fp1 = computeTurnFingerprint([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'world' },
  ]);
  const fp2 = computeTurnFingerprint([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'world updated' },
  ]);
  assert.notEqual(fp1, fp2);

  ledger.setCached('s1', fp1, { hint: 'next', hints: ['next'], meta: { strategy: 'full-prefix' } });
  assert.equal(ledger.getCached('s1', fp1)?.hint, 'next');
  assert.equal(ledger.getCached('s1', fp2), null);

  ledger.recordOutcome({
    ok: true,
    meta: {
      strategy: 'full-prefix',
      latencyMs: 800,
      usage: { cacheReadTokens: 9000, inputTokens: 1000, cacheWriteTokens: 0 },
      cacheHitRate: 0.9,
    },
  });
  const stats = ledger.getStats('s1');
  assert.equal(stats.fullPrefixCount, 1);
  assert.equal(stats.avgCacheHitRate, 0.9);
  assert.equal(stats.avgLatencyMs, 800);
  assert.equal(stats.session.paused, false);
});
