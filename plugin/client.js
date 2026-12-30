// Browser half of dsh-composer-predict (DSH Web & Desktop):
// - Official `conversation.input.placeholder` chain slot for native ghost text
// - `conversation.composer.dock` engine anchor + breathing dot (>160ms) + cache/latency pill + transparent pause/resume pill
// - `plugins.bundle.settings` live settings panel
// - Windows/CJK triple IME guardrail + popup/overlay menu guard + Tab / Alt+Up/Down / Alt+R / Esc shortcuts
window.__ModuleLoader__.load({
  id: 'dsh-composer-predict',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require('react');

    const ROUTE_PREDICT = '/api/composer-predict';
    const ROUTE_FEEDBACK = '/api/composer-predict/feedback';
    const SETTLE_DELAY_MS = 280;
    const SLOW_LOADING_MS = 160;
    const MAX_CANDIDATES = 3;
    const NS = 'composer-predict';
    const SLOT_ID = 'composer-predict';
    const PACKAGE_NAME = 'dsh-composer-predict';

    const zh = {
      'ghost.accept': 'Tab 采纳',
      'ghost.cycle': 'Alt+↑↓ 切换',
      'ghost.refresh': 'Alt+R 换一批',
      'dock.paused': '预测已暂停 · 点击恢复',
      'dock.loading': '正在预测下一句…',
      'dock.cacheTitle': '同前缀缓存命中与耗时',
      'set.title': '输入框预测设置',
      'set.enabled': '启用输入框预测',
      'set.contextStrategy': '上下文策略',
      'set.contextStrategy.auto': '自动（同模型同前缀缓存 / 异模型精简）',
      'set.contextStrategy.full-prefix': '始终同前缀缓存复用',
      'set.contextStrategy.compact': '始终精简上下文',
      'set.reasoningEffort': '思考强度',
      'set.reasoningEffort.inherit': '继承主会话（保缓存命中）',
      'set.reasoningEffort.lowest': '最低思考强度（省 token）',
      'set.locale': '预测语言',
      'set.locale.auto': '跟随对话',
      'set.locale.zh': '中文',
      'set.locale.en': 'English',
      'set.candidateCount': '候选数量（1–3）',
      'set.maxHintChars': '单条最大字符数（20–240）',
      'set.maxOutputTokens': '非思考输出上限',
      'set.thinkingMaxOutputTokens': '思考模式输出上限',
      'set.timeoutMs': '超时（毫秒）',
      'set.perSessionCooldownMs': '单会话冷却（毫秒）',
      'set.unusedStreakLimit': '连续未采纳自动暂停阈值（0 关闭）',
      'set.showStats': '显示缓存命中率与耗时徽标',
      'set.route': '主路由覆盖（provider/model）',
      'set.empty': '留空 = 跟随主会话或辅助模型',
      'set.debug': '开启调试日志',
      'set.readonly': '当前配置只读',
    };

    const en = {
      'ghost.accept': 'Tab',
      'ghost.cycle': 'Alt+↑↓',
      'ghost.refresh': 'Alt+R',
      'dock.paused': 'Predictions paused · Resume',
      'dock.loading': 'Predicting next prompt…',
      'dock.cacheTitle': 'Prompt cache hit rate and latency',
      'set.title': 'Composer Predict Settings',
      'set.enabled': 'Enable composer predictions',
      'set.contextStrategy': 'Context strategy',
      'set.contextStrategy.auto': 'Auto (same-model prefix cache / cross-model compact)',
      'set.contextStrategy.full-prefix': 'Always full-prefix cache reuse',
      'set.contextStrategy.compact': 'Always compact recent turns',
      'set.reasoningEffort': 'Reasoning effort',
      'set.reasoningEffort.inherit': 'Inherit session effort (keeps KV cache)',
      'set.reasoningEffort.lowest': 'Lowest effort (lower token cost)',
      'set.locale': 'Prediction language',
      'set.locale.auto': 'Follow conversation',
      'set.locale.zh': '中文',
      'set.locale.en': 'English',
      'set.candidateCount': 'Candidate count (1–3)',
      'set.maxHintChars': 'Max hint length (20–240)',
      'set.maxOutputTokens': 'Output token cap',
      'set.thinkingMaxOutputTokens': 'Thinking output token cap',
      'set.timeoutMs': 'Timeout (ms)',
      'set.perSessionCooldownMs': 'Per-session cooldown (ms)',
      'set.unusedStreakLimit': 'Auto-pause after unused streak (0 = off)',
      'set.showStats': 'Show cache hit rate & latency pill',
      'set.route': 'Route override (provider/model)',
      'set.empty': 'empty = follow conversation / aux model',
      'set.debug': 'Enable debug logging',
      'set.readonly': 'Configuration is read-only',
    };

    const KEY_STYLE = {
      marginLeft: '7px',
      padding: '0 5px',
      borderRadius: '5px',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
      fontSize: '11px',
      opacity: '0.78',
      whiteSpace: 'nowrap',
    };
    const PILL_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '5px',
      padding: '1px 7px',
      borderRadius: '999px',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
      fontSize: '11px',
      opacity: '0.75',
      userSelect: 'none',
      lineHeight: '18px',
    };
    const DOT_STYLE = {
      display: 'inline-block',
      width: '6px',
      height: '6px',
      borderRadius: '999px',
      background: 'currentColor',
      opacity: '0.45',
    };
    const ROW_STYLE = {
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: '12px',
      margin: '6px 0',
      fontSize: '13px',
    };
    const INPUT_STYLE = {
      width: '210px',
      padding: '3px 8px',
      borderRadius: '6px',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
      background: 'transparent',
      color: 'inherit',
      fontSize: '13px',
    };

    const NUMBER_FIELDS = [
      ['candidateCount', 1, 3],
      ['maxHintChars', 20, 240],
      ['maxOutputTokens', 32, 2048],
      ['thinkingMaxOutputTokens', 128, 4096],
      ['timeoutMs', 1000, 120000],
      ['perSessionCooldownMs', 0, 600000],
      ['unusedStreakLimit', 0, 100],
    ];

    exports.inject = ['slots', 'sessions', 'locale', 'configForms'];

    // Shared reactive stores across dock and placeholder slot components
    const visible = new Map(); // sessionId -> { text, index, total, streaming, meta }
    const remembered = new Map(); // sessionId -> { hints, index, meta }
    const dockState = new Map(); // sessionId -> { loadingSlow, paused, meta, onResume }
    const watchers = new Set();
    let reelect = null;

    function publish() {
      try {
        reelect?.();
      } catch {
        // slot unmounted
      }
      notify();
    }
    function subscribe(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    }
    function notify() {
      for (const fn of [...watchers]) fn();
    }

    function settled(previous, next) {
      return previous === true && next === false;
    }

    function requestable(state) {
      const phase = state?.phase;
      return (
        typeof state?.draft === 'string' &&
        state.draft.trim() === '' &&
        state.composing !== true &&
        (phase === 'plain' || phase === 'claimed')
      );
    }

    function stillValid(state, hint) {
      return hint != null && requestable(state);
    }

    function composerOf(anchor) {
      const root = anchor?.closest?.('[data-composer-dock]')?.parentElement ?? null;
      return root === null
        ? null
        : {
            root,
            composing: root.querySelector('[data-composer-composing]') !== null,
          };
    }

    function isVisibleElement(el) {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      return rect.height > 0 && rect.width > 0;
    }

    function menuOpen(root) {
      if (!root || typeof root.querySelector !== 'function') return false;
      const overlay = root.querySelector('[data-composer-overlay]');
      if (overlay !== null && [...overlay.children].some((child) => isVisibleElement(child))) {
        return true;
      }
      const popup = root.querySelector('[role="listbox"], [role="menu"]');
      if (popup !== null && isVisibleElement(popup)) return true;
      return false;
    }

    function candidatesOf(data) {
      if (data === null || typeof data !== 'object' || typeof data.hint !== 'string' || data.hint === '') {
        return null;
      }
      const hints = [data.hint];
      for (const text of Array.isArray(data.hints) ? data.hints : []) {
        if (hints.length >= MAX_CANDIDATES) break;
        if (typeof text === 'string' && text !== '' && !hints.includes(text)) hints.push(text);
      }
      return hints;
    }

    function formatStatsLabel(meta) {
      if (!meta || typeof meta !== 'object') return null;
      const parts = [];
      if (meta.strategy === 'full-prefix') {
        if (typeof meta.cacheHitRate === 'number') {
          parts.push('⚡ ' + Math.round(meta.cacheHitRate * 100) + '%');
        } else {
          parts.push('⚡ prefix');
        }
      } else if (meta.strategy === 'compact') {
        parts.push('compact');
      }
      if (typeof meta.latencyMs === 'number' && Number.isFinite(meta.latencyMs)) {
        const secs = meta.latencyMs >= 1000
          ? (meta.latencyMs / 1000).toFixed(1) + 's'
          : Math.round(meta.latencyMs) + 'ms';
        parts.push(secs);
      }
      if (meta.cached === true) {
        parts.push('mem');
      }
      return parts.length > 0 ? parts.join(' · ') : null;
    }

    function formatStatsTooltip(meta, fallbackTitle) {
      if (!meta || typeof meta !== 'object') return fallbackTitle;
      const lines = [];
      if (meta.provider && meta.model) lines.push('Model: ' + meta.provider + '/' + meta.model);
      if (meta.strategy) lines.push('Strategy: ' + meta.strategy + (meta.fallbackReason ? ' (' + meta.fallbackReason + ')' : ''));
      if (meta.usage) {
        lines.push(
          'Tokens: cacheRead=' + (meta.usage.cacheReadTokens ?? 0) +
          ', input=' + (meta.usage.inputTokens ?? 0) +
          ', cacheWrite=' + (meta.usage.cacheWriteTokens ?? 0),
        );
      }
      if (typeof meta.latencyMs === 'number') lines.push('Latency: ' + Math.round(meta.latencyMs) + 'ms');
      return lines.length > 0 ? lines.join('\n') : fallbackTitle;
    }

    function sendFeedback(sessionId, action) {
      try {
        void fetch(ROUTE_FEEDBACK, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, action }),
        }).catch(() => {});
      } catch {
        // ignore network errors on fire-and-forget telemetry
      }
    }

    /** Official `conversation.input.placeholder` chain slot component. */
    function PlaceholderHint(props) {
      const item = React.useSyncExternalStore(subscribe, () => visible.get(props.sessionId) ?? null);
      if (item == null) return null;
      const badge = (kind, text) =>
        React.createElement('span', { 'data-composer-predict': kind, style: KEY_STYLE }, text);
      const children = [item.text, badge('hint-key', props.t('ghost.accept'))];
      if (item.total > 1) {
        children.push(
          badge('hint-count', item.index + 1 + '/' + item.total),
          badge('hint-key', props.t('ghost.cycle')),
        );
      }
      if (!item.streaming) {
        children.push(badge('hint-refresh', props.t('ghost.refresh')));
      }
      return React.createElement(
        'span',
        { 'data-composer-predict': 'ghost', 'data-composer-ghost': '' },
        ...children,
      );
    }

    /** Live Settings panel mounted inside DSH's Plugin Manager (`plugins.bundle.settings`). */
    function SettingsPanel(props) {
      const form = props.form;
      const snap = React.useSyncExternalStore((cb) => form.subscribe(cb), () => form.getSnapshot());
      if (props.subject?.kind !== 'bundle' || props.subject.pkg?.name !== PACKAGE_NAME) return null;
      const v = snap.value;
      if (snap.status !== 'ready' || v === null || typeof v !== 'object') return null;
      const t = props.t;
      const ro = snap.writable === false;

      const row = (key, control) =>
        React.createElement('label', { key, style: ROW_STYLE }, React.createElement('span', null, t('set.' + key)), control);

      const checkbox = (key, defaultVal) =>
        row(
          key,
          React.createElement('input', {
            type: 'checkbox',
            disabled: ro,
            checked: v[key] ?? defaultVal,
            onChange: (e) => void form.set(key, e.target.checked),
          }),
        );

      const select = (key, values, fallback) =>
        row(
          key,
          React.createElement(
            'select',
            {
              disabled: ro,
              value: v[key] ?? fallback,
              style: INPUT_STYLE,
              onChange: (e) => void form.set(key, e.target.value),
            },
            ...values.map((val) => React.createElement('option', { key: val, value: val }, t('set.' + key + '.' + val))),
          ),
        );

      const num = ([key, min, max]) =>
        row(
          key,
          React.createElement('input', {
            type: 'number',
            min,
            max,
            disabled: ro,
            defaultValue: v[key] ?? '',
            key: String(v[key]),
            style: INPUT_STYLE,
            onBlur: (e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n) && n >= min && n <= max && n !== v[key]) {
                void form.set(key, Math.trunc(n));
              }
            },
          }),
        );

      const route = (v.provider ?? '') + '/' + (v.model ?? '');
      const rows = [
        checkbox('enabled', true),
        select('contextStrategy', ['auto', 'full-prefix', 'compact'], 'auto'),
        select('reasoningEffort', ['inherit', 'lowest'], 'inherit'),
        select('locale', ['auto', 'zh', 'en'], 'auto'),
        ...NUMBER_FIELDS.map(num),
        checkbox('showStats', true),
        row(
          'route',
          React.createElement('input', {
            type: 'text',
            disabled: ro,
            defaultValue: route === '/' ? '' : route,
            key: route,
            placeholder: t('set.empty'),
            style: INPUT_STYLE,
            onBlur: (e) => {
              const text = e.target.value.trim();
              if (text === '') {
                return void form.mutate([
                  { op: 'set', path: ['provider'], value: '' },
                  { op: 'set', path: ['model'], value: '' },
                ]);
              }
              const at = text.indexOf('/');
              if (at > 0 && at < text.length - 1) {
                void form.mutate([
                  { op: 'set', path: ['provider'], value: text.slice(0, at).trim() },
                  { op: 'set', path: ['model'], value: text.slice(at + 1).trim() },
                ]);
              }
            },
          }),
        ),
        checkbox('debug', false),
      ];

      return React.createElement(
        'section',
        { 'data-composer-predict': 'settings', style: { marginBottom: '12px' } },
        React.createElement('div', { style: { fontSize: '14px', fontWeight: 500, margin: '8px 0' } }, t('set.title')),
        ...rows,
        ro ? React.createElement('p', { style: { opacity: 0.7, fontSize: '12px' } }, t('set.readonly')) : null,
      );
    }

    /** Per-composer prediction state machine. */
    function createEngine(deps) {
      const { sessionId, input, anchor, list, readRunning } = deps;
      let hint = null; // { hints: string[], index: number, streaming: boolean, meta: object | null }
      let abort = null;
      let slowTimer = null;
      let running = readRunning(sessionId);
      let epoch = 0;
      let requestedEpoch = -1;
      let dismissed = false;
      let ignoredSentForEpoch = -1;
      let attempts = 0;
      let aborted = false;
      let stopped = false;

      const snapshot = () => {
        try {
          return {
            ...input.state.getSnapshot(),
            composing: composerOf(anchor())?.composing === true,
          };
        } catch {
          return { draft: '', draftRev: -1, phase: 'inert', composing: false };
        }
      };

      function mark(state, detail) {
        const label = detail === undefined ? state : state + ':' + detail;
        const element = anchor();
        if (element?.dataset !== undefined) element.dataset.composerPredictState = label;
      }

      function updateDock(patch) {
        const prev = dockState.get(sessionId) ?? {
          loadingSlow: false,
          paused: false,
          meta: null,
          onResume: resume,
        };
        const next = { ...prev, ...patch, onResume: resume };
        dockState.set(sessionId, next);
        notify();
      }

      function clearSlowTimer() {
        if (slowTimer !== null) {
          clearTimeout(slowTimer);
          slowTimer = null;
        }
        const cur = dockState.get(sessionId);
        if (cur?.loadingSlow) updateDock({ loadingSlow: false });
      }

      function hide() {
        hint = null;
        if (visible.delete(sessionId)) publish();
      }

      function show(hints, index, opts = {}) {
        if (!Array.isArray(hints) || hints.length === 0) return hide();
        const total = hints.length;
        const at = Math.min(Math.max(index ?? 0, 0), total - 1);
        const streaming = opts.streaming === true;
        const meta = opts.meta ?? hint?.meta ?? null;
        hint = { hints, index: at, streaming, meta };
        const prev = visible.get(sessionId);
        const nextVisible = { text: hints[at], index: at, total, streaming, meta };
        if (
          prev !== undefined &&
          prev.text === nextVisible.text &&
          prev.index === nextVisible.index &&
          prev.total === nextVisible.total &&
          prev.streaming === nextVisible.streaming
        ) {
          if (meta !== null) updateDock({ meta, paused: false });
          return;
        }
        visible.set(sessionId, nextVisible);
        if (meta !== null) updateDock({ meta, paused: false });
        if (prev === undefined) {
          mark('shown', String(hints[at].length));
          publish();
        } else {
          notify();
        }
      }

      function remember() {
        if (hint !== null && !hint.streaming) {
          remembered.set(sessionId, { hints: hint.hints, index: hint.index, meta: hint.meta });
        }
      }

      function cycle(delta) {
        if (hint === null || hint.hints.length <= 1) return;
        const total = hint.hints.length;
        const nextIdx = (hint.index + delta + total) % total;
        show(hint.hints, nextIdx, { streaming: hint.streaming, meta: hint.meta });
        if (remembered.has(sessionId)) {
          remembered.set(sessionId, { hints: hint.hints, index: hint.index, meta: hint.meta });
        }
      }

      function accept() {
        if (hint === null) return false;
        if (!requestable(snapshot())) {
          hide();
          return false;
        }
        const chosen = hint.hints[hint.index];
        const span = input.actions?.captureInsertion?.();
        if (span == null || input.actions?.insertText?.(chosen, span) !== true) {
          hide();
          return false;
        }
        ignoredSentForEpoch = epoch;
        hide();
        input.focus?.();
        sendFeedback(sessionId, 'accepted');
        return true;
      }

      function dismiss() {
        dismissed = true;
        ignoredSentForEpoch = epoch;
        hide();
        sendFeedback(sessionId, 'dismissed');
      }

      function regenerate() {
        if (stopped || running !== false || !requestable(snapshot())) return;
        const prevHints = hint?.hints ? [...hint.hints] : remembered.get(sessionId)?.hints ?? [];
        dismissed = false;
        remembered.delete(sessionId);
        hide();
        void request({ forceRefresh: true, exclude: prevHints, skipDelay: true });
      }

      function resume() {
        updateDock({ paused: false });
        dismissed = false;
        sendFeedback(sessionId, 'resume');
        void request({ forceRefresh: true, exclude: [], skipDelay: true });
      }

      async function consumeNdjson(reader, controller) {
        const decoder = new TextDecoder();
        let buffer = '';
        let confirmed = false;
        const feed = (line) => {
          if (!line) return;
          let data = null;
          try {
            data = JSON.parse(line);
          } catch {
            return;
          }
          if (data?.meta?.paused === true) {
            updateDock({ paused: true, meta: null });
            hide();
            return;
          }
          if (data?.type === 'partial') {
            if (typeof data.hint !== 'string' || !data.hint) return;
            if (dismissed || !requestable(snapshot())) {
              controller.abort();
              return;
            }
            clearSlowTimer();
            show([data.hint], 0, { streaming: true, meta: null });
            return;
          }
          // Final message (or legacy {"hint","hints"})
          if (data?.hint === '') {
            hide();
            return;
          }
          if (typeof data?.hint !== 'string') return;
          if (dismissed || !requestable(snapshot())) {
            controller.abort();
            return;
          }
          const hints = candidatesOf(data);
          if (hints === null) return;
          confirmed = true;
          clearSlowTimer();
          show(hints, 0, { streaming: false, meta: data.meta ?? null });
        };

        for (;;) {
          const { value, done } = await reader.read();
          if (controller.signal.aborted) return false;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let at;
          while ((at = buffer.indexOf('\n')) >= 0) {
            feed(buffer.slice(0, at).trim());
            buffer = buffer.slice(at + 1);
          }
        }
        if (buffer.trim() !== '') feed(buffer.trim());
        return confirmed;
      }

      async function request(opts = {}) {
        const { forceRefresh = false, exclude = [], skipDelay = false } = opts;
        const controller = new AbortController();
        abort?.abort();
        abort = controller;
        mark('request', sessionId);

        try {
          if (!skipDelay) {
            await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS));
            if (controller.signal.aborted) return;
          }
          if (!requestable(snapshot())) return mark('skip', 'draft-moved');

          clearSlowTimer();
          slowTimer = setTimeout(() => {
            if (!controller.signal.aborted && hint === null) {
              updateDock({ loadingSlow: true });
            }
          }, SLOW_LOADING_MS);

          const payload = {
            sessionId,
            stream: true,
            ...(forceRefresh ? { forceRefresh: true } : {}),
            ...(exclude.length > 0 ? { exclude } : {}),
          };
          const response = await fetch(ROUTE_PREDICT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;

          const reason = response.headers.get('x-composer-predict-reason') ?? '';
          if (response.status !== 200) {
            return mark('reply', response.status + (reason ? ' ' + reason : ''));
          }

          const contentType = response.headers.get('content-type') ?? '';
          const reader = contentType.includes('ndjson') ? response.body?.getReader?.() : undefined;
          if (reader !== undefined) {
            const confirmed = await consumeNdjson(reader, controller);
            if (controller.signal.aborted) return;
            if (hint === null) return mark('reply', 'empty');
            if (confirmed) remember();
            return;
          }

          const data = await response.json();
          if (data?.meta?.paused === true) {
            updateDock({ paused: true, meta: null });
            hide();
            return mark('reply', 'paused');
          }
          const hints = candidatesOf(data);
          if (hints === null) return mark('reply', 'empty');
          if (!requestable(snapshot())) return mark('drop', 'draft-moved');
          clearSlowTimer();
          show(hints, 0, { streaming: false, meta: data.meta ?? null });
          remember();
        } catch (error) {
          if (!controller.signal.aborted) mark('error', String(error?.name ?? error));
        } finally {
          clearSlowTimer();
          if (abort === controller) abort = null;
          if (controller.signal.aborted) aborted = true;
          pump();
        }
      }

      function restore() {
        const cached = remembered.get(sessionId);
        if (
          cached !== undefined &&
          running === false &&
          !dismissed &&
          hint === null &&
          abort === null &&
          requestable(snapshot())
        ) {
          show(cached.hints, cached.index, { streaming: false, meta: cached.meta ?? null });
        }
      }

      function pump() {
        const dock = dockState.get(sessionId);
        if (
          stopped ||
          running !== false ||
          dismissed ||
          dock?.paused === true ||
          hint !== null ||
          abort !== null ||
          !requestable(snapshot())
        ) {
          return;
        }
        const cached = remembered.get(sessionId);
        if (cached !== undefined) {
          return show(cached.hints, cached.index, { streaming: false, meta: cached.meta ?? null });
        }
        if (requestedEpoch === epoch && !(aborted && attempts < 2)) return;
        aborted = false;
        requestedEpoch = epoch;
        attempts += 1;
        void request();
      }

      function onState() {
        const state = snapshot();
        const hadHint = hint !== null;
        if (hadHint && !stillValid(state, hint)) {
          // User started typing their own text over a visible hint without pressing Tab.
          if (typeof state.draft === 'string' && state.draft.trim().length > 0 && ignoredSentForEpoch !== epoch) {
            ignoredSentForEpoch = epoch;
            sendFeedback(sessionId, 'ignored');
          }
          hide();
        }
        if (!requestable(state)) {
          abort?.abort();
          abort = null;
          return;
        }
        pump();
      }

      function onRunning(next) {
        const previous = running;
        running = next;
        if (next === true && previous !== true) {
          epoch += 1;
          dismissed = false;
          remembered.delete(sessionId);
          updateDock({ meta: null });
          hide();
          attempts = 0;
          aborted = false;
        }
        if (settled(previous, next)) pump();
      }

      function onKeyDown(event) {
        // Triple IME guard (Windows Sogou/Microsoft Pinyin/Rime + CJK composition safety)
        if (event.isComposing || event.keyCode === 229) return;
        const key = event.key;
        const isCycle = key === 'ArrowDown' || key === 'ArrowUp';
        const isRefresh = (key === 'r' || key === 'R') && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
        if (!isRefresh && hint === null) return;
        if (!isRefresh && !isCycle && key !== 'Tab' && key !== 'Escape') return;

        const parts = composerOf(anchor());
        if (parts === null || parts.composing || !parts.root.contains(document.activeElement) || menuOpen(parts.root)) {
          return;
        }

        if (isRefresh) {
          if (!requestable(snapshot())) return;
          event.preventDefault();
          event.stopPropagation();
          regenerate();
          return;
        }

        if (isCycle) {
          if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hint.hints.length <= 1) return;
          event.preventDefault();
          event.stopPropagation();
          cycle(key === 'ArrowDown' ? 1 : -1);
          return;
        }

        if (key === 'Escape') {
          dismiss();
          return;
        }

        // Tab accepts into editable draft (never auto-sends)
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        event.preventDefault();
        event.stopPropagation();
        accept();
      }

      function onCompositionStart() {
        abort?.abort();
        abort = null;
        hide();
      }

      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('compositionstart', onCompositionStart, true);
      const offState = input.state.subscribe?.(onState);
      const offList = list?.subscribe?.(() => onRunning(readRunning(sessionId)));
      if (running === true) remembered.delete(sessionId);
      else restore();

      return {
        stop() {
          stopped = true;
          clearSlowTimer();
          document.removeEventListener('keydown', onKeyDown, true);
          document.removeEventListener('compositionstart', onCompositionStart, true);
          offState?.();
          offList?.();
          abort?.abort();
          dockState.delete(sessionId);
          hide();
        },
        accept,
        cycle,
        dismiss,
        regenerate,
        resume,
        hide,
        onRunning,
      };
    }

    /** Dock component: hidden anchor + subtle telemetry / loading dot / pause-resume pill. */
    function ComposerPredictDock(props) {
      const { sessionId, input, list, form, readRunning, t } = props;
      const anchorRef = React.useRef(null);
      const formSnap = React.useSyncExternalStore(
        (cb) => (form?.subscribe ? form.subscribe(cb) : () => {}),
        () => (form?.getSnapshot ? form.getSnapshot() : null),
      );
      const liveVal = formSnap?.status === 'ready' && formSnap.value && typeof formSnap.value === 'object' ? formSnap.value : null;
      const enabled = liveVal?.enabled !== undefined ? liveVal.enabled !== false : props.enabled !== false;
      const showStats = liveVal?.showStats !== undefined ? liveVal.showStats !== false : props.showStats !== false;
      const dock = React.useSyncExternalStore(subscribe, () => dockState.get(sessionId) ?? null);
      const activeHint = React.useSyncExternalStore(subscribe, () => visible.get(sessionId) ?? null);

      React.useEffect(() => {
        if (enabled === false || input?.state === undefined) return undefined;
        const engine = createEngine({
          sessionId,
          input,
          list,
          readRunning,
          anchor: () => anchorRef.current,
        });
        return () => engine.stop();
      }, [sessionId, input, enabled]);

      const children = [
        React.createElement('span', {
          key: 'anchor',
          ref: anchorRef,
          hidden: true,
          'data-composer-predict-anchor': SLOT_ID,
        }),
      ];

      if (enabled !== false && dock?.paused === true) {
        children.push(
          React.createElement(
            'button',
            {
              key: 'paused',
              type: 'button',
              'data-composer-predict': 'paused',
              style: { ...PILL_STYLE, background: 'transparent', color: 'inherit', cursor: 'pointer' },
              onClick: () => dock.onResume?.(),
            },
            t('dock.paused'),
          ),
        );
      } else if (enabled !== false && dock?.loadingSlow === true && activeHint === null) {
        children.push(
          React.createElement('span', {
            key: 'loading',
            'data-composer-predict': 'loading',
            title: t('dock.loading'),
            style: DOT_STYLE,
          }),
        );
      } else if (enabled !== false && showStats !== false && activeHint !== null && dock?.meta) {
        const label = formatStatsLabel(dock.meta);
        if (label) {
          children.push(
            React.createElement(
              'span',
              {
                key: 'stats',
                'data-composer-predict': 'stats',
                title: formatStatsTooltip(dock.meta, t('dock.cacheTitle')),
                style: PILL_STYLE,
              },
              label,
            ),
          );
        }
      }

      return React.createElement(React.Fragment, null, ...children);
    }

    exports.apply = function apply(ctx, config) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'composer-predict: dictionaries');
      ctx.inject(['slots', 'sessions', 'configForms'], (scope) => {
        const form = scope.configForms?.get?.(SLOT_ID) ?? null;

        scope.slots.inject('conversation.composer.dock', () =>
          scope.slots.register(
            {
              name: 'conversation.composer.dock',
              id: SLOT_ID,
              order: 50,
              locale: NS,
              inject: (sessionId) => {
                const actx = scope.sessions.scope(sessionId);
                const conversation = actx?.get?.('conversation');
                const list = scope.sessions.list;
                return {
                  sessionId,
                  input: conversation?.input?.for(actx),
                  list,
                  form,
                  enabled: config?.enabled !== false,
                  showStats: config?.showStats !== false,
                  readRunning: (id) => list?.getSnapshot?.()?.byId?.[id]?.running,
                };
              },
            },
            ComposerPredictDock,
          ),
        );

        scope.slots.inject('conversation.input.placeholder', () => {
          let dispose = null;
          const install = () => {
            dispose?.();
            dispose = scope.slots.register(
              {
                name: 'conversation.input.placeholder',
                id: SLOT_ID,
                priority: 50,
                locale: NS,
                select: (owner) => visible.get(owner?.sessionId) ?? null,
              },
              PlaceholderHint,
            );
          };
          reelect = install;
          install();
          return () => {
            if (reelect === install) reelect = null;
            dispose?.();
            dispose = null;
          };
        });

        if (form !== null) {
          scope.slots.inject('plugins.bundle.settings', () =>
            scope.slots.register(
              {
                name: 'plugins.bundle.settings',
                id: SLOT_ID,
                order: 60,
                locale: NS,
              },
              (props) => React.createElement(SettingsPanel, { ...props, form }),
            ),
          );
        }
      });
    };

    /** Export internals for direct node:test verification. */
    exports.__internals = {
      ROUTE_PREDICT,
      ROUTE_FEEDBACK,
      NS,
      settled,
      requestable,
      stillValid,
      composerOf,
      menuOpen,
      candidatesOf,
      formatStatsLabel,
      createEngine,
      PlaceholderHint,
      ComposerPredictDock,
      SettingsPanel,
      visible,
      remembered,
      dockState,
      publish,
      subscribe,
    };

    return module.exports;
  },
});
