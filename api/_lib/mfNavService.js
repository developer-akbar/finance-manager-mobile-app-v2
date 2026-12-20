/**
 * Server-Side Mutual Fund NAV Service for FinMan
 *
 * Shared by:
 * - Vercel Serverless Functions (`api/mf/[schemeCode].js`, `api/mf/search.js`)
 * - Vite Dev Server middleware (`vite.config.js`)
 * - Automated regression tests (`src/tests/mf_nav_service.test.js`)
 *
 * Eliminates browser CORS failures by fetching AMFI/MFAPI data server-side,
 * validating payloads strictly, caching valid responses for 6 hours with
 * up to 72-hour stale-if-error fallback, deduplicating concurrent requests,
 * enforcing max 5 concurrent upstream requests, and retrying transient failures.
 */

const MFAPI_BASE_URL = 'https://api.mfapi.in/mf';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const SEVENTY_TWO_HOURS_MS = 72 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_BACKOFF_MS = 300;
const DEFAULT_MAX_CONCURRENCY = 5;

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Validates AMFI scheme code (5-7 numeric digits).
 */
export function isValidSchemeCode(code) {
  return /^\d{5,7}$/.test(String(code || '').trim());
}

/**
 * Validates NAV date string (`DD-MM-YYYY` or `YYYY-MM-DD`).
 * Returns normalized Date or null if invalid.
 */
export function parseNavDate(dateStr) {
  const raw = String(dateStr || '').trim();
  if (!raw) return null;

  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return dt;
    }
    return null;
  }

  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return dt;
    }
    return null;
  }

  return null;
}

/**
 * Validates and normalizes an upstream MFAPI latest response into FinMan's API contract.
 * Throws an Error with `retryable: false` if malformed/invalid.
 */
export function validateAndNormalizeLatestPayload(schemeCode, json, options = {}) {
  if (!json || typeof json !== 'object') {
    const err = new Error('Malformed JSON payload from upstream NAV API');
    err.retryable = false;
    throw err;
  }

  const meta = json.meta;
  if (!meta || typeof meta !== 'object' || !meta.scheme_name) {
    const err = new Error('Missing scheme metadata in upstream NAV response');
    err.retryable = false;
    throw err;
  }

  if (!Array.isArray(json.data) || json.data.length === 0) {
    const err = new Error('No NAV data entries returned by upstream');
    err.retryable = false;
    throw err;
  }

  const latest = json.data[0];
  const navNum = Number(latest?.nav);
  if (!Number.isFinite(navNum) || navNum <= 0) {
    const err = new Error('Invalid or non-positive NAV value');
    err.retryable = false;
    throw err;
  }

  const navDateStr = String(latest?.date || '').trim();
  if (!parseNavDate(navDateStr)) {
    const err = new Error('Invalid or missing NAV date');
    err.retryable = false;
    throw err;
  }

  const prevEntry = json.data[1];
  const prevNavNum = prevEntry ? Number(prevEntry.nav) : NaN;
  const previousNav = Number.isFinite(prevNavNum) && prevNavNum > 0 ? prevNavNum : null;
  const previousDate = previousNav && parseNavDate(prevEntry?.date) ? String(prevEntry.date).trim() : null;

  const isinGrowth = meta.isin_growth ? String(meta.isin_growth).trim().toUpperCase() : null;
  const isinDiv = meta.isin_div_reinvestment ? String(meta.isin_div_reinvestment).trim().toUpperCase() : null;
  const primaryIsin = isinGrowth || isinDiv || null;

  return {
    ok: true,
    schemeCode: String(meta.scheme_code || schemeCode).trim(),
    schemeName: String(meta.scheme_name).trim(),
    fundHouse: meta.fund_house ? String(meta.fund_house).trim() : null,
    schemeCategory: meta.scheme_category ? String(meta.scheme_category).trim() : null,
    isin: primaryIsin,
    isinGrowth,
    isinDivReinvestment: isinDiv,
    nav: navNum,
    date: navDateStr,
    previousNav,
    previousDate,
    source: options.source || 'finman-mf-nav-api',
    fetchedAt: options.fetchedAt || new Date().toISOString(),
    cached: Boolean(options.cached),
    stale: Boolean(options.stale),
    staleReason: options.staleReason || null
  };
}

function parseRetryAfterMs(retryAfterHeader, maxWaitMs = 5000) {
  if (!retryAfterHeader) return null;
  const raw = String(retryAfterHeader).trim();
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, maxWaitMs);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(delta, maxWaitMs) : 0;
  }
  return null;
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Creates a bounded concurrency limiter (max N active tasks).
 */
function createSemaphore(maxConcurrent) {
  let active = 0;
  const queue = [];
  return async function runWithLimit(fn) {
    if (active >= maxConcurrent) {
      await new Promise(resolve => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      if (queue.length > 0) {
        const next = queue.shift();
        next();
      }
    }
  };
}

/**
 * Creates a shared cache store:
 * - Uses in-memory Map in all environments (plus optional distributed REST KV
 *   when KV_REST_API_URL/KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL/TOKEN
 *   are configured on Vercel, enabling cross-instance persistence beyond Edge CDN).
 */
function createDefaultCacheStore(fetchImpl) {
  const mem = new Map();
  const kvUrl = (typeof process !== 'undefined' && (process.env?.KV_REST_API_URL || process.env?.UPSTASH_REDIS_REST_URL)) || '';
  const kvToken = (typeof process !== 'undefined' && (process.env?.KV_REST_API_TOKEN || process.env?.UPSTASH_REDIS_REST_TOKEN)) || '';
  const hasKv = Boolean(kvUrl && kvToken);

  return {
    async get(key) {
      if (mem.has(key)) return mem.get(key);
      if (!hasKv) return null;
      try {
        const res = await fetchImpl(`${kvUrl.replace(/\/+$/, '')}/get/${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${kvToken}` }
        });
        if (!res.ok) return null;
        const json = await res.json();
        if (!json?.result) return null;
        const parsed = typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
        if (parsed && typeof parsed === 'object') {
          mem.set(key, parsed);
          return parsed;
        }
      } catch {
        // Fail-silent to allow upstream fetch
      }
      return null;
    },
    async set(key, value, ttlSeconds = 259200) {
      mem.set(key, value);
      if (!hasKv) return;
      try {
        await fetchImpl(`${kvUrl.replace(/\/+$/, '')}/set/${encodeURIComponent(key)}?EX=${ttlSeconds}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${kvToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(value)
        });
      } catch {
        // Fail-silent
      }
    },
    _mem: mem
  };
}

export function createMfNavService(config = {}) {
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const nowFn = config.nowFn || (() => Date.now());
  const cacheTtlMs = config.cacheTtlMs ?? SIX_HOURS_MS;
  const staleIfErrorMs = config.staleIfErrorMs ?? SEVENTY_TWO_HOURS_MS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoffMs = config.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxConcurrency = config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  const cacheStore = config.cacheStore || createDefaultCacheStore(fetchImpl);
  const inFlightLatest = new Map();
  const inFlightHistory = new Map();
  const runLimited = createSemaphore(maxConcurrency);

  const baseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  };
  const freshCacheHeader = 'public, s-maxage=21600, stale-while-revalidate=3600, stale-if-error=259200';
  const freshHeaders = {
    ...baseHeaders,
    'Cache-Control': freshCacheHeader,
    'CDN-Cache-Control': freshCacheHeader,
    'Vercel-CDN-Cache-Control': freshCacheHeader
  };

  async function fetchJsonWithRetry(url) {
    return runLimited(async () => {
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetchImpl(url, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              'User-Agent': 'FinMan-NAV-Service/1.0'
            },
            signal: controller.signal
          });
          clearTimeout(timer);

          if (!res.ok) {
            const err = new Error(`Upstream HTTP ${res.status}`);
            err.status = res.status;
            err.retryable = RETRYABLE_STATUSES.has(res.status);
            const retryAfterMs = res.status === 429
              ? parseRetryAfterMs(res.headers?.get?.('retry-after'))
              : null;
            if (err.retryable && attempt < maxRetries) {
              const backoff = retryAfterMs !== null ? retryAfterMs : baseBackoffMs * Math.pow(2, attempt);
              await sleep(backoff);
              continue;
            }
            throw err;
          }

          let json;
          try {
            json = await res.json();
          } catch {
            const err = new Error('Malformed JSON from upstream NAV API');
            err.status = 502;
            err.retryable = false;
            throw err;
          }

          return json;
        } catch (err) {
          clearTimeout(timer);
          if (err?.name === 'AbortError') {
            lastErr = new Error(`Upstream request timed out after ${timeoutMs}ms`);
            lastErr.status = 504;
            lastErr.retryable = true;
          } else {
            lastErr = err;
            if (lastErr.retryable === undefined) {
              lastErr.retryable = true;
            }
          }

          if (lastErr.retryable && attempt < maxRetries) {
            await sleep(baseBackoffMs * Math.pow(2, attempt));
            continue;
          }
          throw lastErr;
        }
      }
      throw lastErr || new Error('Upstream NAV fetch failed');
    });
  }

  async function getLatestNav(schemeCodeRaw) {
    const schemeCode = String(schemeCodeRaw || '').trim();
    if (!isValidSchemeCode(schemeCode)) {
      return {
        status: 400,
        headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
        body: {
          ok: false,
          schemeCode,
          nav: null,
          date: null,
          cached: false,
          stale: false,
          error: 'Invalid mutual fund scheme code'
        }
      };
    }

    const now = nowFn();
    const latestKey = `mf:latest:${schemeCode}`;
    const cachedEntry = await cacheStore.get(latestKey);
    if (cachedEntry && now - cachedEntry.cachedAtMs < cacheTtlMs) {
      return {
        status: 200,
        headers: freshHeaders,
        body: {
          ...cachedEntry.payload,
          cached: true,
          stale: false,
          staleReason: null
        }
      };
    }

    if (inFlightLatest.has(schemeCode)) {
      return inFlightLatest.get(schemeCode);
    }

    const promise = (async () => {
      try {
        // Fetch scheme series (contains data[0] = latest NAV and data[1] = previous published NAV,
        // handling weekends/holidays cleanly; /latest only returns 1 entry without previousNav).
        const json = await fetchJsonWithRetry(`${MFAPI_BASE_URL}/${schemeCode}`);
        const normalized = validateAndNormalizeLatestPayload(schemeCode, json, {
          fetchedAt: new Date(nowFn()).toISOString(),
          cached: false,
          stale: false
        });
        await cacheStore.set(latestKey, {
          cachedAtMs: nowFn(),
          payload: normalized
        }, Math.ceil(staleIfErrorMs / 1000));
        return {
          status: 200,
          headers: freshHeaders,
          body: normalized
        };
      } catch (err) {
        const staleEntry = await cacheStore.get(latestKey);
        const ageMs = staleEntry ? nowFn() - staleEntry.cachedAtMs : Infinity;
        if (staleEntry && ageMs <= staleIfErrorMs) {
          return {
            status: 200,
            headers: {
              ...baseHeaders,
              'Cache-Control': 'no-store',
              'CDN-Cache-Control': 'no-store',
              'Vercel-CDN-Cache-Control': 'no-store'
            },
            body: {
              ...staleEntry.payload,
              cached: true,
              stale: true,
              staleReason: err.message || 'Upstream unavailable; serving cached NAV'
            }
          };
        }

        const outStatus = err?.status === 404 ? 404 : (err?.status === 504 ? 504 : 502);
        return {
          status: outStatus,
          headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
          body: {
            ok: false,
            schemeCode,
            nav: null,
            date: null,
            cached: false,
            stale: false,
            error: 'Unable to fetch valid mutual fund NAV from upstream'
          }
        };
      } finally {
        inFlightLatest.delete(schemeCode);
      }
    })();

    inFlightLatest.set(schemeCode, promise);
    return promise;
  }

  async function getSchemeHistory(schemeCodeRaw) {
    const schemeCode = String(schemeCodeRaw || '').trim();
    if (!isValidSchemeCode(schemeCode)) {
      return {
        status: 400,
        headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
        body: { ok: false, schemeCode, error: 'Invalid mutual fund scheme code' }
      };
    }

    const now = nowFn();
    const historyKey = `mf:history:${schemeCode}`;
    const cached = await cacheStore.get(historyKey);
    if (cached && now - cached.cachedAtMs < cacheTtlMs) {
      return {
        status: 200,
        headers: freshHeaders,
        body: { ...cached.payload, cached: true, stale: false }
      };
    }

    if (inFlightHistory.has(schemeCode)) {
      return inFlightHistory.get(schemeCode);
    }

    const promise = (async () => {
      try {
        const json = await fetchJsonWithRetry(`${MFAPI_BASE_URL}/${schemeCode}`);
        if (!json || !json.meta || !Array.isArray(json.data) || json.data.length === 0) {
          throw new Error('Malformed or empty historical NAV series');
        }
        const payload = {
          ok: true,
          schemeCode: String(json.meta.scheme_code || schemeCode).trim(),
          meta: json.meta,
          data: json.data,
          source: 'finman-mf-nav-api',
          fetchedAt: new Date(nowFn()).toISOString(),
          cached: false,
          stale: false
        };
        await cacheStore.set(historyKey, { cachedAtMs: nowFn(), payload }, Math.ceil(staleIfErrorMs / 1000));
        return {
          status: 200,
          headers: freshHeaders,
          body: payload
        };
      } catch (err) {
        const stale = await cacheStore.get(historyKey);
        if (stale && nowFn() - stale.cachedAtMs <= staleIfErrorMs) {
          return {
            status: 200,
            headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
            body: { ...stale.payload, cached: true, stale: true }
          };
        }
        return {
          status: err?.status === 404 ? 404 : 502,
          headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
          body: { ok: false, schemeCode, error: 'Unable to fetch scheme history' }
        };
      } finally {
        inFlightHistory.delete(schemeCode);
      }
    })();

    inFlightHistory.set(schemeCode, promise);
    return promise;
  }

  async function searchSchemes(queryRaw) {
    const query = String(queryRaw || '').trim();
    if (query.length < 2) {
      return {
        status: 400,
        headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
        body: { ok: false, results: [], error: 'Search query must be at least 2 characters' }
      };
    }

    const searchKey = `mf:search:${query.toLowerCase()}`;
    const now = nowFn();
    const cached = await cacheStore.get(searchKey);
    if (cached && now - cached.cachedAtMs < cacheTtlMs) {
      return {
        status: 200,
        headers: freshHeaders,
        body: { ok: true, results: cached.results, cached: true }
      };
    }

    try {
      const json = await fetchJsonWithRetry(`${MFAPI_BASE_URL}/search?q=${encodeURIComponent(query)}`);
      if (!Array.isArray(json)) {
        throw new Error('Invalid search response');
      }
      const results = json
        .filter(item => item && item.schemeCode && item.schemeName)
        .slice(0, 25)
        .map(item => ({
          schemeCode: String(item.schemeCode).trim(),
          schemeName: String(item.schemeName).trim()
        }));

      await cacheStore.set(searchKey, { cachedAtMs: nowFn(), results }, Math.ceil(cacheTtlMs / 1000));
      return {
        status: 200,
        headers: freshHeaders,
        body: { ok: true, results, cached: false }
      };
    } catch {
      return {
        status: 502,
        headers: { ...baseHeaders, 'Cache-Control': 'no-store' },
        body: { ok: false, results: [], error: 'Mutual fund search unavailable' }
      };
    }
  }

  /**
   * Unified Node HTTP request handler for Vercel Serverless Functions and Vite dev middleware.
   */
  async function handleNodeRequest(req, res) {
    if (req.method && req.method !== 'GET') {
      res.statusCode = 405;
      Object.entries(baseHeaders).forEach(([k, v]) => res.setHeader(k, v));
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname.replace(/\/+$/, '');
    const segments = pathname.split('/').filter(Boolean);
    const lastSeg = segments[segments.length - 1] || '';

    let result;
    if (lastSeg === 'search' || pathname.endsWith('/api/mf/search')) {
      const q = req.query?.q ?? reqUrl.searchParams.get('q') ?? '';
      result = await searchSchemes(q);
    } else {
      const schemeCode = req.query?.schemeCode ?? lastSeg;
      const mode = req.query?.mode ?? reqUrl.searchParams.get('mode') ?? 'latest';
      result = mode === 'history'
        ? await getSchemeHistory(schemeCode)
        : await getLatestNav(schemeCode);
    }

    res.statusCode = result.status;
    Object.entries(result.headers).forEach(([k, v]) => res.setHeader(k, v));
    res.end(JSON.stringify(result.body));
  }

  return {
    getLatestNav,
    getSchemeHistory,
    searchSchemes,
    handleNodeRequest,
    _internal: { cacheStore }
  };
}

export const defaultMfNavService = createMfNavService();
