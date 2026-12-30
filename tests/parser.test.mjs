import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStreamLineParser,
  isPossibleSentinelPrefix,
  isSentinel,
  normalizeCandidateLine,
  parseCandidates,
  sanitizeCandidate,
  unicodeLength,
} from '../src/parser.mjs';

test('unicodeLength counts Unicode scalars including CJK and astral emoji', () => {
  assert.equal(unicodeLength('hello'), 5);
  assert.equal(unicodeLength('运行测试并检查日志'), 9);
  assert.equal(unicodeLength('⚡🚀'), 2);
});

test('normalizeCandidateLine strips accidental numbering, bullets, and matching quotes', () => {
  assert.equal(normalizeCandidateLine('1. Run the unit tests'), 'Run the unit tests');
  assert.equal(normalizeCandidateLine('2) 把这个改成 TypeScript'), '把这个改成 TypeScript');
  assert.equal(normalizeCandidateLine('- "Show the full diff"'), 'Show the full diff');
  assert.equal(normalizeCandidateLine('• “帮我补一个回归测试”'), '帮我补一个回归测试');
  assert.equal(normalizeCandidateLine('`npm test`'), 'npm test');
});

test('isSentinel and isPossibleSentinelPrefix suppress NONE flicker', () => {
  assert.equal(isSentinel('NONE'), true);
  assert.equal(isSentinel('none.'), true);
  assert.equal(isSentinel('NO_SUGGESTION'), true);
  assert.equal(isSentinel('null'), true);
  assert.equal(isSentinel('Now run npm test'), false);

  assert.equal(isPossibleSentinelPrefix('N'), true);
  assert.equal(isPossibleSentinelPrefix('NO'), true);
  assert.equal(isPossibleSentinelPrefix('NON'), true);
  assert.equal(isPossibleSentinelPrefix('NONE'), true);
  assert.equal(isPossibleSentinelPrefix('Now run tests'), false);
  assert.equal(isPossibleSentinelPrefix('帮我'), false);
});

test('sanitizeCandidate enforces length, voice, filler, echo, duplicate, and exclude guards', () => {
  assert.equal(sanitizeCandidate('跑一下刚才新增的单测'), '跑一下刚才新增的单测');
  assert.equal(sanitizeCandidate('a'.repeat(241)), null);
  assert.equal(sanitizeCandidate('a'.repeat(240)), 'a'.repeat(240));
  assert.equal(sanitizeCandidate('x'), null);
  assert.equal(sanitizeCandidate('line1\u2028line2'), null);
  assert.equal(sanitizeCandidate('Would you like me to run tests?'), null);
  assert.equal(sanitizeCandidate('需要我帮你提交代码吗？'), null);
  assert.equal(sanitizeCandidate('好的'), null);
  assert.equal(sanitizeCandidate('Thanks!'), null);
  assert.equal(sanitizeCandidate('Output literally NONE if empty'), null);
  assert.equal(
    sanitizeCandidate('跑一下单测！', { lastUserText: '跑一下单测' }),
    null,
  );
  assert.equal(
    sanitizeCandidate('帮我提交 PR', { exclude: ['帮我提交 PR'] }),
    null,
  );
});

test('parseCandidates respects NONE abstention, deduplication, and candidateCount cap', () => {
  assert.deepEqual(parseCandidates('NONE\n跑一下单测'), []);
  assert.deepEqual(
    parseCandidates('1. 跑一下单测\n2. 跑一下单测！\n3. 看看 git diff\n4. 推到远端分支\n5. 第四条会被截断', {
      candidateCount: 3,
    }),
    ['跑一下单测', '看看 git diff', '推到远端分支'],
  );
});

test('createStreamLineParser suppresses NONE prefix flicker and aborts immediately on NONE\\n', () => {
  const partials = [];
  const parser = createStreamLineParser({
    candidateCount: 3,
    onPartial: (p) => partials.push(p),
  });

  assert.equal(parser.push('N').shouldStop, false);
  assert.equal(parser.push('O').shouldStop, false);
  assert.equal(parser.push('NE').shouldStop, false);
  assert.deepEqual(partials, []);

  assert.equal(parser.push('\n').shouldStop, true);
  assert.deepEqual(parser.finish(), []);
});

test('createStreamLineParser streams Line 1 safely and preserves trailing usage before stopping on extra line', () => {
  const partials = [];
  const parser = createStreamLineParser({
    candidateCount: 2,
    onPartial: (p) => partials.push(p),
  });

  assert.equal(parser.push('帮').shouldStop, false);
  assert.equal(parser.push('我跑一下').shouldStop, false);
  assert.equal(parser.push('全量测试\n').shouldStop, false);
  assert.equal(partials.includes('帮我跑一下'), true);
  assert.equal(partials[partials.length - 1], '帮我跑一下全量测试');

  // Second candidate finishes with newline — should NOT early-stop yet so final usage chunk arrives
  assert.equal(parser.push('顺便检查下 git status\n').shouldStop, false);
  // As soon as model starts emitting an unwanted 3rd line, early-stop triggers immediately
  assert.equal(parser.push('多余的第三行').shouldStop, true);

  assert.deepEqual(parser.finish(), ['帮我跑一下全量测试', '顺便检查下 git status']);
});
