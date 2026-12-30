import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(__dirname, '../plugin/client.js');

function loadClientModule({ fetchImpl } = {}) {
  const listeners = new Map();
  const mockDocument = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
  };

  let loadedExports = null;
  const mockWindow = {
    __ModuleLoader__: {
      load({ factory }) {
        loadedExports = factory((id) => {
          if (id === 'react') {
            return {
              Fragment: Symbol('Fragment'),
              createElement: (type, props, ...children) => ({ type, props, children }),
              useRef: (v) => ({ current: v }),
              useEffect: () => {},
              useSyncExternalStore: (_sub, getSnap) => getSnap(),
            };
          }
          throw new Error(`Unexpected require: ${id}`);
        });
      },
    },
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    fetch: fetchImpl ?? (async () => ({ status: 204, headers: new Headers() })),
    AbortController,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    console,
  };

  const code = fs.readFileSync(CLIENT_PATH, 'utf8');
  vm.runInNewContext(code, sandbox, { filename: CLIENT_PATH });
  return { exports: loadedExports, document: mockDocument };
}

function makeFakeComposer({ composing = false, overlayVisible = false } = {}) {
  const activeEl = { tagName: 'TEXTAREA' };
  const overlayChild = {
    getBoundingClientRect: () => ({ height: overlayVisible ? 120 : 0, width: overlayVisible ? 200 : 0 }),
  };
  const root = {
    contains: (el) => el === activeEl,
    querySelector(selector) {
      if (selector === '[data-composer-composing]') return composing ? {} : null;
      if (selector === '[data-composer-overlay]') return overlayVisible ? { children: [overlayChild] } : null;
      if (selector === '[role="listbox"], [role="menu"]') return null;
      return null;
    },
  };
  const anchor = {
    dataset: {},
    closest: (sel) => (sel === '[data-composer-dock]' ? { parentElement: root } : null),
  };
  return {
    root,
    anchor,
    activeEl,
    setComposing(val) {
      composing = val;
    },
    setOverlayVisible(val) {
      overlayVisible = val;
    },
  };
}

function makeKeyEvent(key, extra = {}) {
  let prevented = false;
  let stopped = false;
  return {
    key,
    keyCode: extra.keyCode ?? 0,
    isComposing: extra.isComposing ?? false,
    altKey: extra.altKey ?? false,
    ctrlKey: extra.ctrlKey ?? false,
    metaKey: extra.metaKey ?? false,
    shiftKey: extra.shiftKey ?? false,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    get prevented() {
      return prevented;
    },
    get stopped() {
      return stopped;
    },
  };
}

test('client pure helpers validate requestable state, candidates, and stats pill format', () => {
  const { exports } = loadClientModule();
  const { requestable, settled, candidatesOf, formatStatsLabel } = exports.__internals;

  assert.equal(settled(true, false), true);
  assert.equal(settled(false, false), false);
  assert.equal(requestable({ draft: '', phase: 'plain', composing: false }), true);
  assert.equal(requestable({ draft: 'abc', phase: 'plain', composing: false }), false);
  assert.equal(requestable({ draft: '', phase: 'plain', composing: true }), false);
  assert.deepEqual([...candidatesOf({ hint: 'A', hints: ['A', 'B', 'C', 'D'] })], ['A', 'B', 'C']);
  assert.equal(formatStatsLabel({ strategy: 'full-prefix', cacheHitRate: 0.98, latencyMs: 850 }), '⚡ 98% · 850ms');
  assert.equal(formatStatsLabel({ strategy: 'compact', latencyMs: 1200 }), 'compact · 1.2s');
});

test('client engine streams NDJSON, cycles Alt+Up/Down, accepts via Tab, regenerates Alt+R, and enforces triple IME + popup guards', async () => {
  const fetchCalls = [];
  const encoder = new TextEncoder();

  const fetchImpl = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : null;
    fetchCalls.push({ url, body: parsedBody });

    if (url === '/api/composer-predict/feedback') {
      return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ ok: true }) };
    }

    const lines = parsedBody?.forceRefresh
      ? [
          JSON.stringify({
            type: 'final',
            hint: '新换的一条建议',
            hints: ['新换的一条建议', '第二条新建议'],
            meta: { strategy: 'full-prefix', cacheHitRate: 0.95, latencyMs: 420 },
          }),
        ]
      : [
          JSON.stringify({ type: 'partial', hint: '跑一下' }),
          JSON.stringify({
            type: 'final',
            hint: '跑一下全部测试',
            hints: ['跑一下全部测试', '检查一下 git diff'],
            meta: { strategy: 'full-prefix', cacheHitRate: 0.98, latencyMs: 610 },
          }),
        ];

    const payload = encoder.encode(`${lines.join('\n')}\n`);
    let sent = false;
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'application/x-ndjson; charset=utf-8' }),
      body: {
        getReader() {
          return {
            async read() {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: payload };
            },
          };
        },
      },
    };
  };

  const { exports, document } = loadClientModule({ fetchImpl });
  const { createEngine, visible } = exports.__internals;
  const composer = makeFakeComposer();
  document.activeElement = composer.activeEl;

  let draft = '';
  let inserted = [];
  let focused = 0;
  let running = true;
  const stateSubs = new Set();
  const listSubs = new Set();

  const input = {
    state: {
      getSnapshot: () => ({ draft, phase: 'plain', draftRev: 1 }),
      subscribe: (fn) => {
        stateSubs.add(fn);
        return () => stateSubs.delete(fn);
      },
    },
    actions: {
      captureInsertion: () => ({ start: 0, end: 0 }),
      insertText: (text) => {
        draft = text;
        inserted.push(text);
        return true;
      },
    },
    focus: () => {
      focused += 1;
    },
  };
  const list = {
    subscribe: (fn) => {
      listSubs.add(fn);
      return () => listSubs.delete(fn);
    },
  };

  const engine = createEngine({
    sessionId: 'sess-ui-1',
    input,
    list,
    readRunning: () => running,
    anchor: () => composer.anchor,
  });

  // Transition running true -> false triggers settle timer + NDJSON fetch
  running = false;
  for (const fn of listSubs) fn();
  await new Promise((r) => setTimeout(r, 360));

  assert.equal(visible.get('sess-ui-1')?.text, '跑一下全部测试');
  assert.equal(visible.get('sess-ui-1')?.total, 2);

  // Alt+ArrowDown cycles to candidate 2
  const downEv = makeKeyEvent('ArrowDown', { altKey: true });
  document.dispatch('keydown', downEv);
  assert.equal(downEv.prevented, true);
  assert.equal(visible.get('sess-ui-1')?.text, '检查一下 git diff');

  // Guard 1: IME isComposing blocks Tab
  const imeEv1 = makeKeyEvent('Tab', { isComposing: true });
  document.dispatch('keydown', imeEv1);
  assert.equal(imeEv1.prevented, false);
  assert.equal(inserted.length, 0);

  // Guard 2: Windows keyCode 229 blocks Tab
  const imeEv2 = makeKeyEvent('Tab', { keyCode: 229 });
  document.dispatch('keydown', imeEv2);
  assert.equal(imeEv2.prevented, false);
  assert.equal(inserted.length, 0);

  // Guard 3: DOM [data-composer-composing] blocks Tab
  composer.setComposing(true);
  const imeEv3 = makeKeyEvent('Tab');
  document.dispatch('keydown', imeEv3);
  assert.equal(imeEv3.prevented, false);
  composer.setComposing(false);

  // Guard 4: Open composer overlay popup blocks Tab
  composer.setOverlayVisible(true);
  const popupEv = makeKeyEvent('Tab');
  document.dispatch('keydown', popupEv);
  assert.equal(popupEv.prevented, false);
  composer.setOverlayVisible(false);

  // Alt+R regenerates with exclude list
  const refreshEv = makeKeyEvent('r', { altKey: true });
  document.dispatch('keydown', refreshEv);
  assert.equal(refreshEv.prevented, true);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(visible.get('sess-ui-1')?.text, '新换的一条建议');
  const refreshReq = fetchCalls.find((c) => c.url === '/api/composer-predict' && c.body.forceRefresh === true);
  assert.deepEqual(refreshReq.body.exclude, ['跑一下全部测试', '检查一下 git diff']);

  // Tab accepts active candidate into draft (never auto-sends) and reports accepted feedback
  const tabEv = makeKeyEvent('Tab');
  document.dispatch('keydown', tabEv);
  assert.equal(tabEv.prevented, true);
  assert.deepEqual(inserted, ['新换的一条建议']);
  assert.equal(focused, 1);
  assert.equal(visible.has('sess-ui-1'), false);
  assert.ok(fetchCalls.some((c) => c.url === '/api/composer-predict/feedback' && c.body.action === 'accepted'));

  // compositionstart immediately hides any active hint
  draft = '';
  const refreshEv2 = makeKeyEvent('r', { altKey: true });
  document.dispatch('keydown', refreshEv2);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(visible.has('sess-ui-1'), true);
  document.dispatch('compositionstart', {});
  assert.equal(visible.has('sess-ui-1'), false);

  engine.stop();
});
