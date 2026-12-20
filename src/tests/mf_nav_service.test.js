/**
 * mf_nav_service.test.js
 *
 * Comprehensive tests for FinMan's Permanent Mutual Fund NAV Reliability Fix:
 * - Server-side /api/mf/:schemeCode validation, caching (6h fresh / 72h stale-if-error),
 *   retry with exponential backoff + Retry-After, timeout, and concurrency cap (5).
 * - Client-side ValuationProvider & historicalAssetPriceService migration (zero browser CORS).
 * - Specific reproduction test for scheme 120847 (and additional schemes).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  createMfNavService,
  defaultMfNavService,
  isValidSchemeCode,
  parseNavDate
} from '../../api/_lib/mfNavService.js';
import ValuationProvider from '../utils/valuationProvider.js';
import { computePortfolio1DReturns, getDailyChangeIndicator, aggregatePositionsForDisplay } from '../utils/portfolioAggregation.js';

const rootDir = process.cwd();

function makeMfPayload(schemeCode, nav = '471.09050', date = '18-12-2026', isin = 'INF966L01986') {
  return {
    meta: {
      fund_house: 'quant Mutual Fund',
      scheme_type: 'Open Ended Schemes',
      scheme_category: 'Equity Scheme - ELSS',
      scheme_code: Number(schemeCode),
      scheme_name: `Test Scheme ${schemeCode}`,
      isin_growth: isin,
      isin_div_reinvestment: null
    },
    data: [
      { date, nav: String(nav) },
      { date: '17-12-2026', nav: '469.50000' }
    ],
    status: 'SUCCESS'
  };
}

test('FinMan Server-Side MF NAV Service & Portfolio Valuation Suite', async (t) => {
  await t.test('1. Validates scheme codes and NAV dates strictly', () => {
    assert.equal(isValidSchemeCode('120847'), true);
    assert.equal(isValidSchemeCode('122639'), true);
    assert.equal(isValidSchemeCode('../120847'), false);
    assert.equal(isValidSchemeCode('abc'), false);
    assert.equal(isValidSchemeCode(''), false);

    assert.ok(parseNavDate('18-12-2026') instanceof Date);
    assert.ok(parseNavDate('2026-12-18') instanceof Date);
    assert.equal(parseNavDate('31-02-2026'), null);
    assert.equal(parseNavDate('invalid'), null);
  });

  await t.test('2. HTTP 200 valid JSON returns normalized FinMan payload with cache headers', async () => {
    const svc = createMfNavService({
      fetchImpl: async () => new Response(JSON.stringify(makeMfPayload('120847')), { status: 200 }),
      baseBackoffMs: 1
    });

    const res = await svc.getLatestNav('120847');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.schemeCode, '120847');
    assert.equal(res.body.isin, 'INF966L01986');
    assert.equal(res.body.nav, 471.0905);
    assert.equal(res.body.date, '18-12-2026');
    assert.equal(res.body.cached, false);
    assert.equal(res.body.stale, false);
    assert.ok(res.headers['Cache-Control'].includes('s-maxage=21600'));
  });

  await t.test('3. HTTP 200 malformed JSON, missing NAV data, and zero/invalid NAV never succeed or cache', async () => {
    const malformedSvc = createMfNavService({
      fetchImpl: async () => new Response('{not-json', { status: 200 }),
      baseBackoffMs: 1
    });
    const r1 = await malformedSvc.getLatestNav('120847');
    assert.equal(r1.status, 502);
    assert.equal(r1.body.ok, false);
    assert.equal(r1.body.nav, null);
    assert.equal(malformedSvc._internal.cacheStore._mem.size, 0);

    const emptySvc = createMfNavService({
      fetchImpl: async () => new Response(JSON.stringify({ meta: { scheme_name: 'X' }, data: [] }), { status: 200 }),
      baseBackoffMs: 1
    });
    const r2 = await emptySvc.getLatestNav('120847');
    assert.equal(r2.status, 502);
    assert.equal(r2.body.ok, false);
    assert.equal(emptySvc._internal.cacheStore._mem.size, 0);

    const zeroSvc = createMfNavService({
      fetchImpl: async () => new Response(JSON.stringify(makeMfPayload('120847', '0')), { status: 200 }),
      baseBackoffMs: 1
    });
    const r3 = await zeroSvc.getLatestNav('120847');
    assert.equal(r3.status, 502);
    assert.equal(r3.body.ok, false);
    assert.equal(zeroSvc._internal.cacheStore._mem.size, 0);
  });

  await t.test('4. HTTP 429 (with Retry-After), HTTP 500, and Timeout retry twice and succeed', async () => {
    let calls429 = 0;
    const svc429 = createMfNavService({
      fetchImpl: async () => {
        calls429++;
        if (calls429 === 1) {
          return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '0' } });
        }
        return new Response(JSON.stringify(makeMfPayload('120847')), { status: 200 });
      },
      baseBackoffMs: 1
    });
    const res429 = await svc429.getLatestNav('120847');
    assert.equal(res429.status, 200);
    assert.equal(calls429, 2);

    let calls500 = 0;
    const svc500 = createMfNavService({
      fetchImpl: async () => {
        calls500++;
        return new Response('Server error', { status: 500 });
      },
      maxRetries: 2,
      baseBackoffMs: 1
    });
    const res500 = await svc500.getLatestNav('120847');
    assert.equal(res500.status, 502);
    assert.equal(calls500, 3); // 1 initial + 2 retries

    let callsTimeout = 0;
    const svcTimeout = createMfNavService({
      fetchImpl: async (_url, opts) => {
        callsTimeout++;
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
      timeoutMs: 15,
      maxRetries: 1,
      baseBackoffMs: 1
    });
    const resTimeout = await svcTimeout.getLatestNav('120847');
    assert.equal(resTimeout.status, 504);
    assert.equal(callsTimeout, 2);
  });

  await t.test('5. Cache hit (6h), cache expiry, and 72h stale-if-error fallback without overwriting valid NAV', async () => {
    let nowMs = 1_700_000_000_000;
    let upstreamMode = 'ok';
    let fetchCount = 0;

    const svc = createMfNavService({
      nowFn: () => nowMs,
      fetchImpl: async () => {
        fetchCount++;
        if (upstreamMode === 'ok') {
          return new Response(JSON.stringify(makeMfPayload('120847', '471.09050', '18-12-2026')), { status: 200 });
        }
        if (upstreamMode === 'zero') {
          return new Response(JSON.stringify(makeMfPayload('120847', '0', '19-12-2026')), { status: 200 });
        }
        return new Response('Down', { status: 503 });
      },
      baseBackoffMs: 1
    });

    // Initial fetch
    const first = await svc.getLatestNav('120847');
    assert.equal(first.status, 200);
    assert.equal(first.body.cached, false);
    assert.equal(fetchCount, 1);

    // Within 6h -> cache hit, no upstream call
    nowMs += 2 * 60 * 60 * 1000;
    const second = await svc.getLatestNav('120847');
    assert.equal(second.status, 200);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.stale, false);
    assert.equal(fetchCount, 1);

    // After 6h expiry -> upstream returns 503 -> serve stale NAV within 72h
    nowMs += 5 * 60 * 60 * 1000;
    upstreamMode = 'down';
    const staleRes = await svc.getLatestNav('120847');
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.body.cached, true);
    assert.equal(staleRes.body.stale, true);
    assert.equal(staleRes.body.nav, 471.0905);
    assert.equal(staleRes.body.date, '18-12-2026');
    assert.equal(staleRes.headers['Cache-Control'], 'no-store');

    // Upstream returns zero NAV -> valid cached NAV must NOT be overwritten
    upstreamMode = 'zero';
    const zeroFallback = await svc.getLatestNav('120847');
    assert.equal(zeroFallback.status, 200);
    assert.equal(zeroFallback.body.stale, true);
    assert.equal(zeroFallback.body.nav, 471.0905);
  });

  await t.test('6. Concurrent requests for same scheme deduplicate and max 5 upstream concurrency is enforced', async () => {
    let inFlight = 0;
    let maxObservedInFlight = 0;
    let totalCalls = 0;

    const svc = createMfNavService({
      fetchImpl: async (url) => {
        totalCalls++;
        inFlight++;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        await new Promise(r => setTimeout(r, 15));
        inFlight--;
        const code = url.match(/\/mf\/(\d+)(?:\/|$)/)?.[1] || '120847';
        return new Response(JSON.stringify(makeMfPayload(code, '100.5')), { status: 200 });
      },
      maxConcurrency: 5,
      baseBackoffMs: 1
    });

    // 5 concurrent identical requests -> 1 upstream call
    const dupResults = await Promise.all(Array.from({ length: 5 }, () => svc.getLatestNav('120847')));
    assert.equal(totalCalls, 1);
    assert.ok(dupResults.every(r => r.status === 200 && r.body.nav === 100.5));

    // 8 distinct concurrent schemes -> max 5 concurrent upstream calls
    const codes = ['120841', '120842', '120843', '120844', '120845', '120846', '120848', '120849'];
    const batchResults = await Promise.all(codes.map(c => svc.getLatestNav(c)));
    assert.ok(batchResults.every(r => r.status === 200));
    assert.ok(maxObservedInFlight <= 5, `Expected <= 5 concurrent upstream fetches, got ${maxObservedInFlight}`);
  });

  await t.test('7. ValuationProvider handles partial failures, preserves valid cached NAV, and reports accurate coverage', async () => {
    const provider = new ValuationProvider();
    provider.clear();

    // Seed valid cached NAV for INF769K01DM9
    provider.cacheMap.set('INF769K01DM9', {
      symbol: 'Mirae Asset ELSS',
      isin: 'INF769K01DM9',
      assetType: 'MUTUAL_FUND',
      price: 52.34,
      currency: 'INR',
      source: 'finman-mf-nav-api',
      asOf: '18-12-2026',
      fetchedAt: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(), // expired 6h TTL
      freshness: 'NAV_AVAILABLE',
      displayLabel: 'Latest NAV',
      isStale: false,
      isAvailable: true,
      error: null
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/mf/120847')) {
        return new Response(JSON.stringify({
          ok: true,
          schemeCode: '120847',
          schemeName: 'Quant ELSS Tax Saver Fund - Direct Plan - Growth Option',
          isin: 'INF966L01986',
          isinGrowth: 'INF966L01986',
          nav: 471.0905,
          date: '18-12-2026',
          source: 'finman-mf-nav-api',
          fetchedAt: new Date().toISOString(),
          cached: false,
          stale: false
        }), { status: 200 });
      }
      // Simulate upstream failure for Mirae (135781) and unvalued fund
      return new Response(JSON.stringify({ ok: false, error: 'Upstream unavailable' }), { status: 502 });
    };

    try {
      const positions = [
        { id: 'p1', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF966L01986', note: 'Quant ELSS', currentUnits: 100, remainingCostBasis: 30000 },
        { id: 'p2', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF769K01DM9', note: 'Mirae ELSS', currentUnits: 200, remainingCostBasis: 8000 },
        { id: 'p3', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF999Z99999', note: 'Unknown Fund', currentUnits: 50, remainingCostBasis: 5000 }
      ];

      const summary = await provider.fetchAllValuations(positions, { forceRefresh: true });
      assert.equal(summary.totalPositions, 3);
      assert.equal(summary.valuedCount, 2); // Quant (fresh) + Mirae (preserved stale cache)

      const vQuant = provider.getValuation(positions[0]);
      assert.equal(vQuant.isValued, true);
      assert.equal(vQuant.nav, 471.0905);
      assert.equal(vQuant.asOf, '18-12-2026');

      const vMirae = provider.getValuation(positions[1]);
      assert.equal(vMirae.isValued, true);
      assert.equal(vMirae.nav, 52.34); // Valid cached NAV preserved!
      assert.equal(vMirae.isStale, true);

      const vUnknown = provider.getValuation(positions[2]);
      assert.equal(vUnknown.isValued, false);
      assert.equal(vUnknown.nav, null); // Never zero!
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await t.test('8. Direct browser fetch to api.mfapi.in is removed; Vercel, Vite, and Android wiring exist', () => {
    const vpSrc = fs.readFileSync(path.join(rootDir, 'src/utils/valuationProvider.js'), 'utf-8');
    const histSrc = fs.readFileSync(path.join(rootDir, 'src/services/historicalAssetPriceService.js'), 'utf-8');
    const viteSrc = fs.readFileSync(path.join(rootDir, 'vite.config.js'), 'utf-8');
    const vercelSrc = fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf-8');

    assert.ok(!vpSrc.includes('https://api.mfapi.in'), 'No direct api.mfapi.in calls anywhere in valuationProvider (Web or Android)');
    assert.ok(!histSrc.includes('fetch(`https://api.mfapi.in'), 'No direct browser fetch to mfapi.in in historicalAssetPriceService');
    assert.ok(vpSrc.includes('/api/mf/') && vpSrc.includes('CapacitorHttp.get'));
    assert.ok(viteSrc.includes("'/api/mf'") && viteSrc.includes('defaultMfNavService'));
    assert.ok(vercelSrc.includes('/((?!api/).*)'));
    assert.ok(fs.existsSync(path.join(rootDir, 'api/mf/[schemeCode].js')));
    assert.ok(fs.existsSync(path.join(rootDir, 'api/mf/search.js')));
  });

  await t.test('10. Cross-instance cacheStore, Vercel CDN headers, malformed-JSON stale fallback, and ?mode=history isolation', async () => {
    const sharedKv = new Map();
    const sharedStore = {
      async get(k) { return sharedKv.get(k) || null; },
      async set(k, v) { sharedKv.set(k, v); }
    };

    let nowMs = 1_700_000_000_000;
    const instanceA = createMfNavService({
      cacheStore: sharedStore,
      nowFn: () => nowMs,
      fetchImpl: async (url) => {
        if (url.endsWith('/latest')) {
          return new Response(JSON.stringify(makeMfPayload('120847', '471.09050', '18-12-2026')), { status: 200 });
        }
        return new Response(JSON.stringify({
          meta: { scheme_code: 120847, scheme_name: 'Quant ELSS' },
          data: [
            { date: '18-12-2026', nav: '471.09050' },
            { date: '17-12-2026', nav: '469.50000' }
          ]
        }), { status: 200 });
      },
      baseBackoffMs: 1
    });

    // Instance A fetches fresh NAV and sets Vercel CDN headers
    const resA = await instanceA.getLatestNav('120847');
    assert.equal(resA.status, 200);
    assert.ok(resA.headers['Vercel-CDN-Cache-Control'].includes('s-maxage=21600'));
    assert.ok(resA.headers['CDN-Cache-Control'].includes('stale-if-error=259200'));

    // Separate Instance B reads from sharedStore without hitting upstream
    let bFetchCount = 0;
    let bMode = 'malformed';
    const instanceB = createMfNavService({
      cacheStore: sharedStore,
      nowFn: () => nowMs,
      fetchImpl: async () => {
        bFetchCount++;
        if (bMode === 'malformed') return new Response('{corrupt-json', { status: 200 });
        return new Response(JSON.stringify({ meta: {}, data: [] }), { status: 200 });
      },
      baseBackoffMs: 1
    });

    const resBHit = await instanceB.getLatestNav('120847');
    assert.equal(resBHit.status, 200);
    assert.equal(resBHit.body.cached, true);
    assert.equal(resBHit.body.nav, 471.0905);
    assert.equal(bFetchCount, 0);

    // Expire 6h cache -> Instance B gets malformed JSON -> returns last known good stale NAV
    nowMs += 7 * 60 * 60 * 1000;
    const resBMalformedStale = await instanceB.getLatestNav('120847');
    assert.equal(resBMalformedStale.status, 200);
    assert.equal(resBMalformedStale.body.stale, true);
    assert.equal(resBMalformedStale.body.nav, 471.0905);
    assert.equal(resBMalformedStale.body.date, '18-12-2026');

    // ?mode=history via handleNodeRequest returns historical structure without touching mf:latest:120847
    const beforeLatest = sharedKv.get('mf:latest:120847');
    let capturedStatus = 0;
    let capturedBody = '';
    const mockRes = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(str) { capturedStatus = this.statusCode; capturedBody = str; }
    };
    await instanceA.handleNodeRequest({ method: 'GET', url: '/api/mf/120847?mode=history' }, mockRes);
    assert.equal(capturedStatus, 200);
    const histJson = JSON.parse(capturedBody);
    assert.equal(histJson.ok, true);
    assert.equal(histJson.data.length, 2);
    assert.deepEqual(sharedKv.get('mf:latest:120847'), beforeLatest, '?mode=history must not interfere with latest NAV cache');
  });

  await t.test('11. Throwing scheme fetch does not abort batch, and older/stale NAV never overwrites newer valid NAV', async () => {
    const provider = new ValuationProvider();
    provider.clear();

    // Seed newer fresh NAV for INF966L01986 (18-12-2026)
    provider.cacheMap.set('INF966L01986', {
      symbol: 'Quant ELSS',
      isin: 'INF966L01986',
      assetType: 'MUTUAL_FUND',
      price: 471.0905,
      currency: 'INR',
      source: 'finman-mf-nav-api',
      asOf: '18-12-2026',
      fetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
      freshness: 'NAV_AVAILABLE',
      displayLabel: 'Latest NAV',
      isStale: false,
      isAvailable: true,
      error: null
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/api/mf/120847')) {
        // Older & stale response attempting to overwrite newer 18-12-2026 NAV
        return new Response(JSON.stringify({
          ok: true,
          schemeCode: '120847',
          schemeName: 'Quant ELSS',
          isin: 'INF966L01986',
          nav: 450.0,
          date: '15-12-2026',
          stale: true,
          cached: true
        }), { status: 200 });
      }
      if (s.includes('/api/mf/122639')) {
        throw new Error('Simulated hard network abort');
      }
      if (s.includes('/api/mf/135781')) {
        return new Response(JSON.stringify({
          ok: true,
          schemeCode: '135781',
          schemeName: 'Mirae Asset ELSS',
          isin: 'INF769K01DM9',
          nav: 54.12,
          date: '18-12-2026',
          stale: false,
          cached: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 502 });
    };

    try {
      const positions = [
        { id: 'q1', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF966L01986', note: 'Quant ELSS', currentUnits: 10, remainingCostBasis: 3000 },
        { id: 'q2', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF879O01027', note: 'Parag Parikh', currentUnits: 10, remainingCostBasis: 500 },
        { id: 'q3', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF769K01DM9', note: 'Mirae ELSS', currentUnits: 10, remainingCostBasis: 400 }
      ];

      const summary = await provider.fetchAllValuations(positions, { forceRefresh: true });
      assert.equal(summary.valuedCount, 2);
      // Newer 471.0905 (18-12-2026) preserved over older/stale 450.0 (15-12-2026)
      assert.equal(provider.getValuation(positions[0]).nav, 471.0905);
      assert.equal(provider.getValuation(positions[0]).asOf, '18-12-2026');
      // Hard network throw on q2 did not abort q3!
      assert.equal(provider.getValuation(positions[2]).isValued, true);
      assert.equal(provider.getValuation(positions[2]).nav, 54.12);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await t.test('9. Live server-side reproduction for scheme 120847 and additional schemes', async () => {
    const r120847 = await defaultMfNavService.getLatestNav('120847');
    assert.equal(r120847.status, 200, `Expected 200 for 120847, got ${r120847.status}`);
    assert.equal(r120847.body.ok, true);
    assert.equal(r120847.body.isin, 'INF966L01986');
    assert.ok(typeof r120847.body.nav === 'number' && r120847.body.nav > 0);
    assert.ok(r120847.body.date);
    assert.ok(typeof r120847.body.previousNav === 'number' && r120847.body.previousNav > 0, 'previousNav must be populated for 1D Return');
    assert.ok(r120847.body.previousDate, 'previousDate must be populated for 1D Return');

    const r122639 = await defaultMfNavService.getLatestNav('122639'); // Parag Parikh Flexi Cap
    assert.equal(r122639.status, 200);
    assert.equal(r122639.body.ok, true);
    assert.ok(r122639.body.nav > 0);
    assert.ok(typeof r122639.body.previousNav === 'number' && r122639.body.previousNav > 0);

    const r135781 = await defaultMfNavService.getLatestNav('135781'); // Mirae Asset ELSS
    assert.equal(r135781.status, 200);
    assert.equal(r135781.body.ok, true);
    assert.ok(r135781.body.nav > 0);
    assert.ok(typeof r135781.body.previousNav === 'number' && r135781.body.previousNav > 0);
  });

  await t.test('12. MF 1D Return: positive, negative, weekend/holiday, missing previousNav, weighted aggregate, and stale exclusion', async () => {
    // 1. Positive return: (110 - 100) * 10 = +100 (+10%)
    const posInd = getDailyChangeIndicator(110, 100, 'MUTUAL_FUND', 10, 'position');
    assert.ok(posInd);
    assert.equal(posInd.cls, 'pos');
    assert.equal(posInd.change, 100);
    assert.equal(posInd.changePct, 10);

    // 2. Negative return: (95 - 100) * 20 = -100 (-5%)
    const negInd = getDailyChangeIndicator(95, 100, 'MUTUAL_FUND', 20, 'position');
    assert.ok(negInd);
    assert.equal(negInd.cls, 'neg');
    assert.equal(negInd.change, -100);
    assert.equal(negInd.changePct, -5);

    // 3. Weekend / market holiday: uses previous published NAV (e.g., Monday 21-12-2026 vs Friday 18-12-2026)
    const weekendSvc = createMfNavService({
      fetchImpl: async () => new Response(JSON.stringify({
        meta: { scheme_code: 120847, scheme_name: 'Quant ELSS', isin_growth: 'INF966L01986' },
        data: [
          { date: '21-12-2026', nav: '475.0000' },
          { date: '18-12-2026', nav: '470.0000' }
        ]
      }), { status: 200 }),
      baseBackoffMs: 1
    });
    const wkndRes = await weekendSvc.getLatestNav('120847');
    assert.equal(wkndRes.body.nav, 475);
    assert.equal(wkndRes.body.previousNav, 470);
    assert.equal(wkndRes.body.previousDate, '18-12-2026');

    // 4, 5 & 6. Weighted aggregate across multiple MF schemes, missing previousNav, and stale exclusion
    const positions = [
      { id: 'mf1', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF111', currentUnits: 100, remainingCostBasis: 9000 },
      { id: 'mf2', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF222', currentUnits: 50, remainingCostBasis: 5500 },
      { id: 'mf3', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF333', currentUnits: 30, remainingCostBasis: 3000 }, // missing previousNav
      { id: 'mf4', status: 'ACTIVE', investmentAccount: 'Mutual Funds', isin: 'INF444', currentUnits: 40, remainingCostBasis: 4000 }  // stale NAV
    ];
    const mockProvider = {
      getValuation(p) {
        if (p.isin === 'INF111') return { isValued: true, nav: 110, previousClose: 100, isStale: false }; // +1000 on 10000 prev
        if (p.isin === 'INF222') return { isValued: true, nav: 90, previousClose: 100, isStale: false };  // -500 on 5000 prev
        if (p.isin === 'INF333') return { isValued: true, nav: 105, previousClose: null, isStale: false }; // missing prev -> excluded
        if (p.isin === 'INF444') return { isValued: true, nav: 120, previousClose: 100, isStale: true };  // stale -> excluded
        return { isValued: false, nav: null, previousClose: null, isStale: true };
      }
    };

    const agg = computePortfolio1DReturns(positions, mockProvider);
    // Weighted: (+1000 - 500) = +500; prevDayValue = 10000 + 5000 = 15000; pct = (500 / 15000) * 100 = 3.33%
    assert.equal(agg.valid1DCount, 2);
    assert.equal(agg.total1DChange, 500);
    assert.equal(agg.previousDayValue, 15000);
    assert.equal(agg.portfolio1DPct, 3.33);
    assert.equal(agg.hasMfIn1D, true);
    assert.equal(agg.hasStaleExcluded, true);

    // Missing previousNav alone returns unavailable (null), never fabricated zero
    const missingOnly = computePortfolio1DReturns([positions[2]], mockProvider);
    assert.equal(missingOnly.total1DChange, null);
    assert.equal(missingOnly.portfolio1DPct, null);
  });

  await t.test('13. Hydrated <6h cache missing previousClose refreshes and populates MF 1D Return for 120847', async () => {
    const origLS = globalThis.localStorage;
    const origFetch = globalThis.fetch;
    const store = new Map();
    store.set('finman_valuation_cache_v1', JSON.stringify({
      INF966L01986: {
        symbol: 'Quant ELSS Tax Saver Fund - Direct Plan - Growth Option',
        isin: 'INF966L01986',
        assetType: 'MUTUAL_FUND',
        price: 471.0905,
        previousClose: null,
        currency: 'INR',
        source: 'finman-mf-nav-api',
        asOf: '18-12-2026',
        fetchedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // 10 mins ago (< 6h TTL!)
        freshness: 'NAV_AVAILABLE',
        displayLabel: 'Latest NAV',
        isStale: false,
        isAvailable: true
      }
    }));
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/mf/120847')) {
        return new Response(JSON.stringify({
          ok: true,
          schemeCode: '120847',
          schemeName: 'Quant ELSS Tax Saver Fund - Direct Plan - Growth Option',
          isin: 'INF966L01986',
          nav: 471.0905,
          date: '18-12-2026',
          previousNav: 471.82,
          previousDate: '17-12-2026',
          cached: false,
          stale: false
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    try {
      const provider = new ValuationProvider();
      const pos = {
        id: 'q120847',
        status: 'ACTIVE',
        investmentAccount: 'Mutual Funds',
        isin: 'INF966L01986',
        note: 'Quant ELSS',
        currentUnits: 10,
        remainingCostBasis: 4000
      };

      // Even without forceRefresh, missing previousClose triggers refresh
      await provider.fetchAllValuations([pos]);
      const val = provider.getValuation(pos);
      assert.equal(val.isValued, true);
      assert.equal(val.nav, 471.0905);
      assert.equal(val.previousClose, 471.82);

      const ret = computePortfolio1DReturns([pos], provider);
      // (471.0905 - 471.82) * 10 = -7.295 -> IEEE-754 rounds to -7.29; (-7.295 / 4718.2) * 100 = -0.15%
      assert.equal(ret.total1DChange, -7.29);
      assert.equal(ret.portfolio1DPct, -0.15);
    } finally {
      globalThis.localStorage = origLS;
      globalThis.fetch = origFetch;
    }
  });

  await t.test('14. MF 1D Return reconciles across all account/platform filters, multi-folio schemes, and individual holdings', () => {
    const positions = [
      // Liquid Mutual Funds - Fareeda Groww - Parag Parikh Folio 101: +0.0895 * 100 = +8.95 (prevVal = 9644.42)
      {
        id: 'p_fg_pp', positionKey: 'MF::LMF::FG::INF879O01027::101', status: 'ACTIVE',
        investmentAccount: 'Liquid Mutual Funds', subAccount: 'Fareeda Groww',
        isin: 'INF879O01027', security: 'Parag Parikh Flexi Cap', note: 'Parag Parikh Flexi Cap',
        folioNumber: '101', holdingMode: 'DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 100, remainingCostBasis: 8000, txns: []
      },
      // Liquid Mutual Funds - Fareeda Groww - Parag Parikh Folio 202: +0.0895 * 200 = +17.90 (prevVal = 19288.84)
      {
        id: 'p_ag_pp', positionKey: 'MF::LMF::FG::INF879O01027::202', status: 'ACTIVE',
        investmentAccount: 'Liquid Mutual Funds', subAccount: 'Fareeda Groww',
        isin: 'INF879O01027', security: 'Parag Parikh Flexi Cap', note: 'Parag Parikh Flexi Cap',
        folioNumber: '202', holdingMode: 'DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 200, remainingCostBasis: 16000, txns: []
      },
      // Liquid Mutual Funds - Fareeda Groww - HDFC Mid-Cap: +1.519 * 50 = +75.95 (prevVal = 11715.15)
      {
        id: 'p_fg_hdfc', positionKey: 'MF::LMF::FG::INF179K01XQ0::303', status: 'ACTIVE',
        investmentAccount: 'Liquid Mutual Funds', subAccount: 'Fareeda Groww',
        isin: 'INF179K01XQ0', security: 'HDFC Mid-Cap Opportunities', note: 'HDFC Mid-Cap Opportunities',
        folioNumber: '303', holdingMode: 'DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 50, remainingCostBasis: 10000, txns: []
      },
      // Mutual Funds Tax Saver - Fareeda Groww - Quant ELSS: -0.7295 * 10 = -7.295 (prevVal = 4718.20)
      {
        id: 'p_fg_quant', positionKey: 'MF::TS::FG::INF966L01986::404', status: 'ACTIVE',
        investmentAccount: 'Mutual Funds Tax Saver', subAccount: 'Fareeda Groww',
        isin: 'INF966L01986', security: 'Quant ELSS Tax Saver', note: 'Quant ELSS Tax Saver',
        folioNumber: '404', holdingMode: 'DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 10, remainingCostBasis: 4000, txns: []
      },
      // Liquid Mutual Funds - Ak ETMoney - Missing previousNav (still valued, excluded from 1D)
      {
        id: 'p_et_noprev', positionKey: 'MF::LMF::ET::INF000NOPREV::505', status: 'ACTIVE',
        investmentAccount: 'Liquid Mutual Funds', subAccount: 'Ak ETMoney',
        isin: 'INF000NOPREV', security: 'New Fund', note: 'New Fund',
        folioNumber: '505', holdingMode: 'NON_DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 20, remainingCostBasis: 2000, txns: []
      },
      // Liquid Mutual Funds - Ak ETMoney - Stale NAV (excluded from 1D)
      {
        id: 'p_et_stale', positionKey: 'MF::LMF::ET::INF000STALE::606', status: 'ACTIVE',
        investmentAccount: 'Liquid Mutual Funds', subAccount: 'Ak ETMoney',
        isin: 'INF000STALE', security: 'Stale Fund', note: 'Stale Fund',
        folioNumber: '606', holdingMode: 'NON_DEMAT', ownershipTag: 'PERSONAL',
        currentUnits: 30, remainingCostBasis: 3000, txns: []
      }
    ];

    const navFixture = {
      INF879O01027: { nav: 96.5337, previousClose: 96.4442, isStale: false },
      INF179K01XQ0: { nav: 235.822, previousClose: 234.303, isStale: false },
      INF966L01986: { nav: 471.0905, previousClose: 471.82, isStale: false },
      INF000NOPREV: { nav: 100.0, previousClose: null, isStale: false },
      INF000STALE: { nav: 55.0, previousClose: 50.0, isStale: true }
    };

    const mockProvider = {
      getValuation(p) {
        const d = navFixture[p.isin];
        const units = p.currentUnits || 0;
        return {
          isValued: true,
          nav: d.nav,
          previousClose: d.previousClose,
          currentValue: Math.round(d.nav * units * 100) / 100,
          unrealizedPnl: Math.round((d.nav * units - p.remainingCostBasis) * 100) / 100,
          returnPercent: 0,
          priceType: 'NAV',
          asOf: '18-12-2026',
          freshness: d.isStale ? 'STALE_NAV' : 'NAV_AVAILABLE',
          isStale: d.isStale
        };
      }
    };

    // 1. All Accounts + All Platforms: 8.95 + 17.90 + 75.95 - 7.295 = +95.505 -> +95.51
    const allRes = computePortfolio1DReturns(positions, mockProvider);
    assert.equal(allRes.valid1DCount, 4);
    assert.equal(allRes.total1DChange, 95.51);
    assert.equal(allRes.hasStaleExcluded, true);

    // 2. Liquid Mutual Funds + All Platforms: 8.95 + 17.90 + 75.95 = +102.80
    const lmfPositions = positions.filter(p => p.investmentAccount === 'Liquid Mutual Funds');
    const lmfRes = computePortfolio1DReturns(lmfPositions, mockProvider);
    assert.equal(lmfRes.valid1DCount, 3);
    assert.equal(lmfRes.total1DChange, 102.8);

    // 3. All Accounts + Fareeda Groww (across Liquid MF & Tax Saver): 8.95 + 17.90 + 75.95 - 7.295 = +95.505 -> +95.51
    const fgPositions = positions.filter(p => p.subAccount === 'Fareeda Groww');
    const fgRes = computePortfolio1DReturns(fgPositions, mockProvider);
    assert.equal(fgRes.valid1DCount, 4);
    assert.equal(fgRes.total1DChange, 95.51);

    // 4. Liquid Mutual Funds + Fareeda Groww: 8.95 + 17.90 + 75.95 = +102.80
    const lmfFgPositions = positions.filter(p => p.investmentAccount === 'Liquid Mutual Funds' && p.subAccount === 'Fareeda Groww');
    const lmfFgRes = computePortfolio1DReturns(lmfFgPositions, mockProvider);
    assert.equal(lmfFgRes.valid1DCount, 3);
    assert.equal(lmfFgRes.total1DChange, 102.8);

    // 5 & 6. Multi-folio Parag Parikh Flexi Cap grouped row aggregates Folio 101 (+8.95) + Folio 202 (+17.90) = +26.85
    const groupedLmf = aggregatePositionsForDisplay(lmfPositions, mockProvider);
    const ppGroup = groupedLmf.find(g => g.isin === 'INF879O01027');
    assert.ok(ppGroup);
    assert.equal(ppGroup.isAggregateGroup, true);
    assert.equal(ppGroup.folioCount, 2);
    assert.equal(ppGroup.valuation.hasOneDay, true);
    assert.equal(ppGroup.valuation.oneDayAmount, 26.85);
    assert.equal(ppGroup.valuation.oneDayPercent, 0.09);

    // 7. Individual folio returns match sum
    const f101 = getDailyChangeIndicator(96.5337, 96.4442, 'MUTUAL_FUND', 100, 'position');
    const f202 = getDailyChangeIndicator(96.5337, 96.4442, 'MUTUAL_FUND', 200, 'position');
    assert.equal(f101.change, 8.95);
    assert.equal(f202.change, 17.9);
  });
});
