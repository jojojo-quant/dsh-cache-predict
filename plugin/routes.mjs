/**
 * Authenticated loopback HTTP/NDJSON routes for dsh-composer-predict.
 *
 * Routes:
 * - POST /api/composer-predict          (NDJSON streaming or JSON prediction)
 * - POST /api/composer-predict/feedback (accepted | dismissed | ignored | resume)
 * - GET  /api/composer-predict/stats    (aggregate & per-session telemetry)
 */

import {
  MAX_BODY_BYTES,
  ROUTE_FEEDBACK,
  ROUTE_PREDICT,
  ROUTE_STATS,
  parseFeedbackRequest,
  parsePredictRequest,
} from '../src/contracts.mjs';
import { hasPredictableTurn } from '../src/compact.mjs';
import {
  computeTurnFingerprint,
  createSessionLedger,
  isSubagentOrSideSession,
} from '../src/gate.mjs';
import { predictNextPrompt } from '../src/predictor.mjs';

const LOOPBACK_V4 = /^127\./u;
const PARTIAL_THROTTLE_MS = 45;

export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  const bare = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return bare === '::1' || bare === 'localhost' || LOOPBACK_V4.test(bare);
}

export function isAllowedOrigin(origin, expectedPort) {
  if (typeof origin !== 'string' || origin === '') return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname;
  const loopback = host === 'localhost' || host === '::1' || host === '[::1]' || LOOPBACK_V4.test(host);
  if (!loopback) return false;
  if (typeof expectedPort !== 'number') return true;
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  return port === expectedPort;
}

function end(res, status, reason) {
  const headers = reason ? { 'x-composer-predict-reason': reason, 'cache-control': 'no-store' } : { 'cache-control': 'no-store' };
  res.writeHead(status, headers);
  res.end();
}

function json(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Shared owner-only loopback admission gate.
 * Supports DSH 0.3/0.4 route-level `peer` and fallback `connection.admit(req)`.
 */
export function admitRequest(req, res, peer, { webServer, connection }) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    end(res, 403, 'non-loopback');
    return false;
  }
  if (peer !== undefined) {
    if (peer?.principal?.kind !== 'owner') {
      end(res, 403, 'not-owner');
      return false;
    }
  } else if (connection !== undefined) {
    let admission;
    try {
      admission = connection.admit(req);
    } catch {
      end(res, 403, 'admit-error');
      return false;
    }
    if ('rejection' in admission) {
      end(res, admission.rejection, 'rejected');
      return false;
    }
    if (admission.peer?.principal?.kind !== 'owner') {
      end(res, 403, 'not-owner');
      return false;
    }
  } else {
    // Fail closed when neither route-level peer nor connection admission service is present.
    end(res, 403, 'no-auth-context');
    return false;
  }
  if (!isAllowedOrigin(req.headers?.origin, webServer?.port)) {
    end(res, 403, 'bad-origin');
    return false;
  }
  if (req.headers?.['sec-fetch-site'] === 'cross-site') {
    end(res, 403, 'cross-site');
    return false;
  }
  return true;
}

function buildCacheKey(sessionHeader, turnFingerprint, config, locale) {
  const route = config.provider && config.model
    ? `${config.provider}/${config.model}`
    : `${sessionHeader?.config?.provider ?? ''}/${sessionHeader?.config?.model ?? ''}`;
  return [
    turnFingerprint,
    route,
    config.contextStrategy,
    config.reasoningEffort,
    config.candidateCount,
    config.maxHintChars,
    locale ?? config.locale,
  ].join('|');
}

export function createHandlers(deps) {
  const {
    ctx,
    config,
    sessions,
    webServer,
    connection,
    auxSlot,
    logger,
    ledger = createSessionLedger(),
    predictFn = predictNextPrompt,
    now = Date.now,
  } = deps;

  async function handlePredict(req, res, peer) {
    try {
      if (req.method !== 'POST') return end(res, 405);
      if (!admitRequest(req, res, peer, { webServer, connection })) return undefined;

      const raw = await readBody(req, MAX_BODY_BYTES);
      if (raw === undefined) return end(res, 413);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return end(res, 400);
      }
      const parsed = parsePredictRequest(body);
      if (!parsed.ok) return end(res, 400, parsed.reason);

      const { sessionId, stream, forceRefresh, locale, exclude } = parsed.request;
      const session = sessions.get(sessionId);
      if (session === undefined) return end(res, 404);
      if (isSubagentOrSideSession(session)) return end(res, 204, 'subagent-session');

      const derivedMessages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
      if (!hasPredictableTurn(derivedMessages)) return end(res, 204, 'no-predictable-turn');

      const gate = ledger.begin(sessionId, {
        now: now(),
        cooldownMs: config.perSessionCooldownMs,
        enabled: config.enabled,
        forceRefresh,
        unusedStreakLimit: config.unusedStreakLimit,
      });

      if (!gate.ok) {
        if (gate.reason === 'paused') {
          return json(
            res,
            200,
            {
              hint: '',
              hints: [],
              meta: { paused: true, reason: 'paused', unusedStreak: gate.unusedStreak },
            },
            { 'x-composer-predict-reason': 'paused' },
          );
        }
        return end(res, 204, gate.reason);
      }

      const disconnect = new AbortController();
      ledger.registerController(sessionId, disconnect);
      const onClose = () => {
        if (res.writableEnded !== true) disconnect.abort(new Error('client-disconnected'));
      };
      res.on?.('close', onClose);

      let ndjsonStarted = false;
      let lastPartialSentAt = 0;

      const ensureNdjsonHeaders = () => {
        if (ndjsonStarted) return;
        ndjsonStarted = true;
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
      };

      const writeNdjson = (payload) => {
        if (res.writableEnded || disconnect.signal.aborted) return;
        ensureNdjsonHeaders();
        res.write(`${JSON.stringify(payload)}\n`);
      };

      try {
        const sessionHeader = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
        const turnFingerprint = computeTurnFingerprint(derivedMessages);
        const cacheKey = buildCacheKey(sessionHeader, turnFingerprint, config, locale);

        if (!forceRefresh && exclude.length === 0) {
          const cached = ledger.getCached(sessionId, cacheKey);
          if (cached) {
            return json(res, 200, {
              hint: cached.hint,
              hints: cached.hints,
              meta: { ...(cached.meta ?? {}), cached: true },
            });
          }
        }

        const onPartial = stream
          ? (partialHint) => {
              if (!ledger.isCurrentGeneration(sessionId, gate.generation)) return;
              const t = now();
              if (lastPartialSentAt > 0 && t - lastPartialSentAt < PARTIAL_THROTTLE_MS) return;
              lastPartialSentAt = t;
              writeNdjson({ type: 'partial', hint: partialHint });
            }
          : undefined;

        const result = await predictFn({
          ctx,
          session,
          config,
          auxSlot,
          locale,
          exclude,
          onPartial,
          signal: disconnect.signal,
          now,
        });

        // Stale check: a new turn or user message started while this prediction was running.
        if (!ledger.isCurrentGeneration(sessionId, gate.generation) || disconnect.signal.aborted) {
          ledger.recordOutcome({ ok: false, reason: 'aborted', meta: result?.meta ?? null });
          if (ndjsonStarted) {
            writeNdjson({ type: 'final', hint: '', hints: [], meta: { aborted: true } });
            res.end();
            return undefined;
          }
          return end(res, 204, 'stale');
        }

        ledger.recordOutcome(result);

        if (!result.ok) {
          if (result.reason !== 'aborted' && config.debug) {
            logger?.info?.(`composer-predict: no suggestion (${result.reason})`, result.meta ?? {});
          }
          if (ndjsonStarted) {
            writeNdjson({ type: 'final', hint: '', hints: [], meta: result.meta ?? { reason: result.reason } });
            res.end();
            return undefined;
          }
          return end(res, 204, result.reason);
        }

        if (exclude.length === 0) {
          ledger.setCached(sessionId, cacheKey, {
            hint: result.hint,
            hints: result.hints,
            meta: result.meta,
          });
        }

        if (ndjsonStarted) {
          writeNdjson({ type: 'final', hint: result.hint, hints: result.hints, meta: result.meta });
          res.end();
          return undefined;
        }
        return json(res, 200, { hint: result.hint, hints: result.hints, meta: result.meta });
      } finally {
        res.off?.('close', onClose);
        ledger.end(sessionId, now());
      }
    } catch (error) {
      logger?.warn?.(error instanceof Error ? error : new Error(String(error)));
      if (!res.headersSent) end(res, 500, 'internal-error');
      else res.destroy();
      return undefined;
    }
  }

  async function handleFeedback(req, res, peer) {
    try {
      if (req.method !== 'POST') return end(res, 405);
      if (!admitRequest(req, res, peer, { webServer, connection })) return undefined;

      const raw = await readBody(req, MAX_BODY_BYTES);
      if (raw === undefined) return end(res, 413);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return end(res, 400);
      }
      const parsed = parseFeedbackRequest(body);
      if (!parsed.ok) return end(res, 400, parsed.reason);

      if (sessions.get(parsed.request.sessionId) === undefined) return end(res, 404);

      const state = ledger.recordFeedback(
        parsed.request.sessionId,
        parsed.request.action,
        config.unusedStreakLimit,
      );
      return json(res, 200, { ok: true, ...state });
    } catch (error) {
      logger?.warn?.(error instanceof Error ? error : new Error(String(error)));
      if (!res.headersSent) end(res, 500, 'internal-error');
      return undefined;
    }
  }

  async function handleStats(req, res, peer) {
    try {
      if (req.method !== 'GET') return end(res, 405);
      if (!admitRequest(req, res, peer, { webServer, connection })) return undefined;
      let sessionId;
      if (typeof req.url === 'string' && req.url.includes('?')) {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          sessionId = url.searchParams.get('sessionId') || undefined;
        } catch {
          // ignore malformed query
        }
      }
      return json(res, 200, ledger.getStats(sessionId));
    } catch (error) {
      logger?.warn?.(error instanceof Error ? error : new Error(String(error)));
      if (!res.headersSent) end(res, 500, 'internal-error');
      return undefined;
    }
  }

  return {
    handlePredict,
    handleFeedback,
    handleStats,
    ledger,
  };
}

/**
 * Register all three loopback routes on `ctx.webServer` and return a combined disposer.
 */
export function registerRoutes(ctx, deps) {
  const handlers = createHandlers({
    ...deps,
    ctx,
    webServer: ctx.webServer,
    connection: ctx.get?.('connection') ?? ctx.connection,
  });
  const disposers = [
    ctx.webServer.register({ kind: 'exact', path: ROUTE_PREDICT, handler: handlers.handlePredict }),
    ctx.webServer.register({ kind: 'exact', path: ROUTE_FEEDBACK, handler: handlers.handleFeedback }),
    ctx.webServer.register({ kind: 'exact', path: ROUTE_STATS, handler: handlers.handleStats }),
  ];
  return () => {
    for (const dispose of disposers) {
      try {
        dispose?.();
      } catch {
        // ignore dispose errors on shutdown
      }
    }
  };
}
