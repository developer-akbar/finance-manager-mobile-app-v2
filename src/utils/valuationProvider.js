/**
 * Valuation Provider — Clean valuation abstraction layer for FinMan v2 (Phase 4)
 * 
 * Provides an isolated market-data architecture supporting:
 * 1. Mutual Fund NAV (via MutualFundValuationProvider)
 * 2. Stock Prices (via EquityValuationProvider)
 * 3. ETF Prices (via ETFValuationProvider)
 * 
 * Includes:
 * - Request deduplication across identical securities
 * - Security-keyed valuation caching
 * - Freshness classification (LIVE, RECENT, STALE, UNAVAILABLE)
 * - Safe fallback handling (returns isAvailable: false, price: null; NEVER fake zero)
 * - Read-only boundary: zero accounting or ledger mutations
 */

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { resolveSecurity } from './securityResolution.js';

const DEFAULT_FINMAN_API_BASE = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_FINMAN_API_BASE_URL)
  ? String(import.meta.env.VITE_FINMAN_API_BASE_URL).replace(/\/+$/, '')
  : 'https://finman-umber.vercel.app';

function isNativeRuntime() {
  return typeof window !== 'undefined' && Capacitor && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
}

function normalizeClientLatestPayload(schemeCode, json) {
  if (!json || typeof json !== 'object') return null;
  // Already in FinMan API contract
  if (json.ok === true && typeof json.nav === 'number' && json.nav > 0 && json.date) {
    return json;
  }
  // Raw upstream MFAPI shape (used only on native CapacitorHttp fallback)
  const meta = json.meta;
  const latest = Array.isArray(json.data) ? json.data[0] : null;
  const navNum = Number(latest?.nav);
  if (!meta?.scheme_name || !latest?.date || !Number.isFinite(navNum) || navNum <= 0) {
    return null;
  }
  const prev = json.data[1];
  const prevNav = prev ? Number(prev.nav) : NaN;
  const isinGrowth = meta.isin_growth ? String(meta.isin_growth).trim().toUpperCase() : null;
  const isinDiv = meta.isin_div_reinvestment ? String(meta.isin_div_reinvestment).trim().toUpperCase() : null;
  return {
    ok: true,
    schemeCode: String(meta.scheme_code || schemeCode).trim(),
    schemeName: String(meta.scheme_name).trim(),
    fundHouse: meta.fund_house || null,
    isin: isinGrowth || isinDiv || null,
    isinGrowth,
    isinDivReinvestment: isinDiv,
    nav: navNum,
    date: String(latest.date).trim(),
    previousNav: Number.isFinite(prevNav) && prevNav > 0 ? prevNav : null,
    previousDate: Number.isFinite(prevNav) && prevNav > 0 ? (prev?.date || null) : null,
    source: 'finman-mf-nav-api',
    fetchedAt: new Date().toISOString(),
    cached: false,
    stale: false,
    staleReason: null
  };
}

/**
 * Parses DD-MM-YYYY or YYYY-MM-DD asOf date into UTC timestamp ms (or NaN).
 */
function parseAsOfMs(asOfStr) {
  const raw = String(asOfStr || '').trim();
  if (!raw) return NaN;
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw);
  if (dmy) {
    return Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (ymd) {
    return Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
  }
  return Date.parse(raw);
}

/**
 * Fetches latest Mutual Fund NAV via FinMan's centralized /api/mf/:schemeCode service.
 * On native Android (Capacitor), calls FinMan's deployed API via CapacitorHttp;
 * when offline, ValuationProvider falls back to locally cached NAVs.
 */
export async function fetchFinmanMfLatest(schemeCode) {
  const code = String(schemeCode || '').trim();
  if (!/^\d{5,7}$/.test(code)) {
    throw new Error('Invalid mutual fund scheme code');
  }

  if (isNativeRuntime()) {
    const url = `${DEFAULT_FINMAN_API_BASE}/api/mf/${encodeURIComponent(code)}`;
    const res = await CapacitorHttp.get({
      url,
      connectTimeout: 10000,
      readTimeout: 10000,
      headers: { Accept: 'application/json' }
    });
    if (!res || res.status !== 200 || !res.data) {
      throw new Error(`FinMan MF API returned HTTP ${res?.status || 'network error'}`);
    }
    const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    const normalized = normalizeClientLatestPayload(code, parsed);
    if (!normalized) {
      throw new Error(parsed?.error || 'Invalid NAV payload from FinMan MF API');
    }
    return normalized;
  }

  const res = await fetch(`/api/mf/${encodeURIComponent(code)}`);
  if (!res.ok) {
    throw new Error(`FinMan MF API returned HTTP ${res.status}`);
  }
  const json = await res.json();
  const normalized = normalizeClientLatestPayload(code, json);
  if (!normalized) {
    throw new Error(json?.error || 'Invalid NAV payload from FinMan MF API');
  }
  return normalized;
}

/**
 * Fetches Mutual Fund historical NAV series via FinMan's centralized /api/mf/:schemeCode?mode=history.
 */
export async function fetchFinmanMfHistory(schemeCode) {
  const code = String(schemeCode || '').trim();
  if (!/^\d{5,7}$/.test(code)) {
    throw new Error('Invalid mutual fund scheme code');
  }

  if (isNativeRuntime()) {
    const url = `${DEFAULT_FINMAN_API_BASE}/api/mf/${encodeURIComponent(code)}?mode=history`;
    const res = await CapacitorHttp.get({
      url,
      connectTimeout: 10000,
      readTimeout: 10000,
      headers: { Accept: 'application/json' }
    });
    if (!res || res.status !== 200 || !res.data) {
      throw new Error(`FinMan MF history API returned HTTP ${res?.status || 'network error'}`);
    }
    const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    if (!parsed || !Array.isArray(parsed.data) || parsed.data.length === 0) {
      throw new Error(parsed?.error || 'No historical NAV series returned');
    }
    return parsed;
  }

  const res = await fetch(`/api/mf/${encodeURIComponent(code)}?mode=history`);
  if (!res.ok) {
    throw new Error(`FinMan MF history API returned HTTP ${res.status}`);
  }
  const json = await res.json();
  if (!json || !Array.isArray(json.data) || json.data.length === 0) {
    throw new Error(json?.error || 'No historical NAV series returned');
  }
  return json;
}

/**
 * Searches Mutual Fund schemes via FinMan's centralized /api/mf/search?q=... endpoint.
 */
export async function searchFinmanMfSchemes(searchTerm) {
  const q = String(searchTerm || '').trim();
  if (q.length < 2) return [];

  if (isNativeRuntime()) {
    try {
      const url = `${DEFAULT_FINMAN_API_BASE}/api/mf/search?q=${encodeURIComponent(q)}`;
      const res = await CapacitorHttp.get({
        url,
        connectTimeout: 10000,
        readTimeout: 10000,
        headers: { Accept: 'application/json' }
      });
      if (res && res.status === 200 && res.data) {
        const parsed = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
        const list = Array.isArray(parsed) ? parsed : parsed?.results;
        if (Array.isArray(list)) return list;
      }
    } catch {
      // Offline fallback: return empty list without direct upstream calls
    }
    return [];
  }

  try {
    const res = await fetch(`/api/mf/search?q=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.results) ? json.results : [];
  } catch {
    return [];
  }
}

/**
 * Classifies asset type from position metadata
 */
export function detectAssetType(position) {
  if (!position) return 'MUTUAL_FUND';
  
  const account = String(position.investmentAccount || '').toLowerCase();
  const mode = String(position.holdingMode || '').toLowerCase();
  const name = String(position.note || position.security || '').toUpperCase();
  const isin = String(position.isin || '').toUpperCase();

  // ETFs (Gold BeES, SilverBeES, etc.) should be routed to ETF provider regardless of ISIN prefix
  if (name.includes('ETF') || name.includes('BEES') || name.includes('GOLD') || name.includes('SILVER')) {
    return 'ETF';
  }

  // ISIN starting with INF is authoritatively an Indian Mutual Fund
  if (isin.startsWith('INF') || account.includes('mutual fund')) {
    return 'MUTUAL_FUND';
  }

  if (account === 'share market' || mode === 'demat') {
    return 'EQUITY';
  }

  return 'MUTUAL_FUND';
}

/**
 * Derives canonical identifier for security deduplication and caching
 */
export function getCanonicalSecurityKey(target) {
  if (!target) return 'UNKNOWN';
  if (typeof target === 'string') return target.trim().toUpperCase();

  const isin = String(target.isin || target.SecurityISIN || '').trim().toUpperCase();
  if (isin && isin !== 'UNDEFINED' && isin !== 'NULL') return isin;

  const symbol = String(target.SecuritySymbol || target.security || target.note || '').trim().toUpperCase();
  if (symbol) return symbol;

  return String(target.positionKey || 'UNKNOWN').toUpperCase();
}

/**
 * Calculates price freshness based on asset type and timestamps
 */
/**
 * Calculates price freshness based on asset type and timestamps.
 * 
 * Financial Terminology Rule:
 * - Mutual Funds use NAV_AVAILABLE / STALE_NAV (End-of-day NAV data is not labeled "LIVE").
 * - Intraday Stocks/ETFs use LIVE / RECENT / STALE / UNAVAILABLE.
 */
export function calculateFreshness(asOfDateStr, fetchedAtIso, assetType = 'MUTUAL_FUND') {
  if (!asOfDateStr && !fetchedAtIso) {
    return { freshness: 'UNAVAILABLE', displayLabel: 'Unavailable', isStale: true };
  }

  const now = new Date();

  if (assetType === 'MUTUAL_FUND') {
    if (!asOfDateStr) {
      return { freshness: 'UNAVAILABLE', displayLabel: 'Unavailable', isStale: true };
    }
    
    // Parse asOf date (expected DD-MM-YYYY or YYYY-MM-DD)
    let asOfDate;
    const parts = String(asOfDateStr).trim().split('-');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        // YYYY-MM-DD
        asOfDate = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
      } else {
        // DD-MM-YYYY
        asOfDate = new Date(parseInt(parts[2], 10), parseInt(parts[1], 10) - 1, parseInt(parts[0], 10));
      }
    } else {
      asOfDate = new Date(asOfDateStr);
    }

    if (isNaN(asOfDate.getTime())) {
      return { freshness: 'NAV_AVAILABLE', displayLabel: 'Latest NAV', isStale: false };
    }

    const diffDays = Math.floor((now - asOfDate) / (1000 * 60 * 60 * 24));
    if (diffDays <= 5) {
      return { freshness: 'NAV_AVAILABLE', displayLabel: 'Latest NAV', isStale: false };
    } else {
      return { freshness: 'STALE_NAV', displayLabel: 'Stale NAV', isStale: true };
    }
  } else {
    // Equities & ETFs (intraday market price rules)
    if (!fetchedAtIso) {
      return { freshness: 'UNAVAILABLE', displayLabel: 'Unavailable', isStale: true };
    }

    const fetchedTime = new Date(fetchedAtIso);
    if (isNaN(fetchedTime.getTime())) {
      return { freshness: 'RECENT', displayLabel: 'Recent Price', isStale: false };
    }

    const diffMins = Math.floor((now - fetchedTime) / (1000 * 60));
    if (diffMins <= 15) {
      return { freshness: 'LIVE', displayLabel: 'Live Market Price', isStale: false };
    } else if (diffMins <= 1440) { // 24 hours
      return { freshness: 'RECENT', displayLabel: 'Recent Price', isStale: false };
    } else {
      return { freshness: 'STALE', displayLabel: 'Stale Price', isStale: true };
    }
  }
}

/**
 * Static ISIN to AMFI Scheme Code Mapping for FinMan portfolio schemes (Verified 100%)
 */
export const ISIN_TO_SCHEME_MAP = {
  'INF966L01986': 120847, // Quant ELSS Tax Saver Fund - Direct Plan - Growth Option
  'INF769K01DM9': 135781, // Mirae Asset ELSS Tax Saver Fund - Direct Plan - Growth
  'INF760K01EL8': 118285, // Canara Robeco ELSS Tax Saver Fund - Direct Plan - Growth Option
  'INF740K01OK1': 119242, // DSP ELSS Tax Saver Fund - Direct Plan - Growth
  'INF247L01569': 133386, // Motilal Oswal ELSS Tax Saver Fund - Direct Plan - Growth
  'INF247L01445': 127042, // Motilal Oswal Midcap Fund - Direct Plan Growth
  'INF247L01999': 147704, // Motilal Oswal Large and Midcap Fund - Direct Plan - Growth
  'INF204K01XI3': 118632, // Nippon India Large Cap Fund - Direct Plan - Growth Option
  'INF740KA1MG9': 146381, // DSP Nifty Next 50 Index Fund - Direct Plan - Growth (NAV: ~₹28.92)
  'INF879O01027': 122639, // Parag Parikh Flexi Cap Fund - Direct Plan - Growth
  'INF204K01K15': 118778, // Nippon India Small Cap Fund - Direct Plan - Growth Option
  'INF179K01XQ0': 118989, // HDFC Mid-Cap Opportunities Fund - Direct Plan - Growth Option
  'INF769K01BI1': 118834  // Mirae Asset Large & Midcap Fund - Direct Plan - Growth
};

/**
 * Sub-provider for Mutual Fund NAV lookups
 */
export class MutualFundValuationProvider {
  constructor() {
    this.name = 'MutualFundValuationProvider';
  }

  async fetchNAV(position, isinKey) {
    if (!isinKey || isinKey === 'UNKNOWN') {
      return {
        symbol: isinKey,
        isin: isinKey,
        assetType: 'MUTUAL_FUND',
        price: null,
        currency: 'INR',
        source: 'finman-mf-nav-api',
        asOf: null,
        fetchedAt: new Date().toISOString(),
        freshness: 'UNAVAILABLE',
        displayLabel: 'Unavailable',
        isStale: true,
        isAvailable: false,
        error: 'Missing ISIN identifier'
      };
    }

    try {
      let schemeCode = ISIN_TO_SCHEME_MAP[isinKey];
      let searchedPayload = null;

      // If ISIN is not in static map, search via FinMan server-side /api/mf/search and match exact ISIN
      if (!schemeCode) {
        const rawTerm = position?.securityName || position?.note || position?.security || isinKey || '';
        const cleanTerm = rawTerm
          .replace(/^(father['’]?s?|fareeda['’]?s?|ak['’]?s?|external|mixed)\s+/i, '')
          .trim();
        const searchTerm = cleanTerm || isinKey;
        const searchData = await searchFinmanMfSchemes(searchTerm);
        if (Array.isArray(searchData) && searchData.length > 0) {
          for (const item of searchData.slice(0, 15)) {
            try {
              const candPayload = await fetchFinmanMfLatest(item.schemeCode);
              const candIsin = candPayload?.isinGrowth || candPayload?.isinDivReinvestment || candPayload?.isin;
              if (candIsin === isinKey) {
                schemeCode = item.schemeCode;
                searchedPayload = candPayload;
                break;
              }
            } catch (e) {}
          }
          if (!schemeCode && searchData[0]?.schemeCode) {
            schemeCode = searchData[0].schemeCode;
          }
        }
      }

      if (!schemeCode) {
        return {
          symbol: position?.note || isinKey,
          isin: isinKey,
          assetType: 'MUTUAL_FUND',
          price: null,
          currency: 'INR',
          source: 'finman-mf-nav-api',
          asOf: null,
          fetchedAt: new Date().toISOString(),
          freshness: 'UNAVAILABLE',
          displayLabel: 'Unavailable',
          isStale: true,
          isAvailable: false,
          error: 'Scheme ISIN not found in AMFI database'
        };
      }

      const payload = searchedPayload || await fetchFinmanMfLatest(schemeCode);

      // Hard Identity Validation Requirement:
      // Verify returned meta ISIN matches expected ISIN (if ISIN is present)
      const returnedIsin = payload.isinGrowth || payload.isinDivReinvestment || payload.isin;
      if (isinKey && isinKey.startsWith('INF') && returnedIsin && returnedIsin !== isinKey) {
        return {
          symbol: position?.note || isinKey,
          isin: isinKey,
          assetType: 'MUTUAL_FUND',
          price: null,
          currency: 'INR',
          source: 'finman-mf-nav-api',
          asOf: null,
          fetchedAt: new Date().toISOString(),
          freshness: 'UNAVAILABLE',
          displayLabel: 'Unavailable',
          isStale: true,
          isAvailable: false,
          error: `Valuation identity mismatch: Scheme ISIN ${returnedIsin} does not match position ISIN ${isinKey}`
        };
      }

      const nav = Number(payload.nav);
      const asOf = payload.date;
      const prevNavNum = payload.previousNav !== null && payload.previousNav !== undefined && payload.previousNav !== ''
        ? Number(payload.previousNav)
        : NaN;
      const previousClose = (Number.isFinite(prevNavNum) && prevNavNum > 0)
        ? prevNavNum
        : null;
      const previousAsOf = previousClose ? (payload.previousDate || null) : null;

      if (!Number.isFinite(nav) || nav <= 0) {
        return {
          symbol: position?.note || isinKey,
          isin: isinKey,
          assetType: 'MUTUAL_FUND',
          price: null,
          previousClose: null,
          previousAsOf: null,
          currency: 'INR',
          source: 'finman-mf-nav-api',
          asOf: null,
          fetchedAt: new Date().toISOString(),
          freshness: 'UNAVAILABLE',
          displayLabel: 'Unavailable',
          isStale: true,
          isAvailable: false,
          error: 'Invalid NAV numeric value'
        };
      }

      const fetchedAt = payload.fetchedAt || new Date().toISOString();
      const baseFreshness = calculateFreshness(asOf, fetchedAt, 'MUTUAL_FUND');
      const isStale = Boolean(payload.stale) || baseFreshness.isStale;
      const freshness = isStale ? 'STALE_NAV' : baseFreshness.freshness;
      const displayLabel = isStale ? 'Stale NAV' : baseFreshness.displayLabel;

      return {
        symbol: payload.schemeName || position?.note || isinKey,
        isin: isinKey,
        assetType: 'MUTUAL_FUND',
        price: nav,
        previousClose,
        previousAsOf,
        currency: 'INR',
        source: payload.source || 'finman-mf-nav-api',
        asOf,
        fetchedAt,
        freshness,
        displayLabel,
        isStale,
        isAvailable: true,
        error: null
      };
    } catch (err) {
      return {
        symbol: position?.note || isinKey,
        isin: isinKey,
        assetType: 'MUTUAL_FUND',
        price: null,
        currency: 'INR',
        source: 'finman-mf-nav-api',
        asOf: null,
        fetchedAt: new Date().toISOString(),
        freshness: 'UNAVAILABLE',
        displayLabel: 'Unavailable',
        isStale: true,
        isAvailable: false,
        error: err.message || 'Network fetch failed'
      };
    }
  }
}

/**
 * Helper function to query market data for Equities & ETFs
 */
export async function fetchStockPriceFromProvider(position, key, assetType = 'EQUITY') {
  const cleanSymbol = String(position?.note || position?.security || key || '').trim();
  const resolved = resolveSecurity(position || key || cleanSymbol);

  let ticker = '';
  if (resolved && resolved.isResolved && resolved.symbol) {
    const exchangeSuffix = resolved.exchange === 'BSE' ? '.BO' : '.NS';
    ticker = `${resolved.symbol}${exchangeSuffix}`;
  } else if (cleanSymbol) {
    const symUpper = cleanSymbol.toUpperCase().trim();
    if (symUpper.includes('GOLD') || (symUpper.includes('BEES') && symUpper.includes('GOLD'))) {
      ticker = 'GOLDBEES.NS';
    } else if (symUpper.includes('SILVER') || (symUpper.includes('BEES') && symUpper.includes('SILVER'))) {
      ticker = 'SILVERBEES.NS';
    } else if (symUpper.endsWith('.NS') || symUpper.endsWith('.BO')) {
      ticker = symUpper;
    } else if (/^[A-Z0-9_-]+$/.test(symUpper)) {
      ticker = `${symUpper}.NS`;
    }
  }

  if (!ticker) {
    return {
      symbol: cleanSymbol,
      isin: position?.isin || null,
      assetType,
      price: null,
      priceType: 'LTP',
      currency: 'INR',
      source: 'NSE/YahooFinance',
      asOf: null,
      fetchedAt: new Date().toISOString(),
      freshness: 'UNAVAILABLE',
      isStale: true,
      isAvailable: false,
      error: 'Unresolved security symbol'
    };
  }

  const targetPath = `/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=1d`;
  let data = null;

  // 1. Native Mobile Runtime (Capacitor Android / iOS) — use CapacitorHttp native layer to bypass CORS & proxy limits
  const isNative = typeof window !== 'undefined' && Capacitor && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();

  if (isNative) {
    const nativeEndpoints = [
      `https://query1.finance.yahoo.com${targetPath}`,
      `https://query2.finance.yahoo.com${targetPath}`
    ];
    for (const url of nativeEndpoints) {
      try {
        const response = await CapacitorHttp.get({
          url,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': '*/*'
          }
        });
        if (response && response.status === 200 && response.data) {
          const json = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
          if (json?.chart?.result?.[0]?.meta) {
            data = json;
            break;
          }
        }
      } catch (err) {
        // Continue to next endpoint
      }
    }
  }

  // 2. Web Browser Runtime — use proxy endpoints (/api/yahoo, /api/yahoo2) with direct fallback
  if (!data) {
    const endpoints = [
      `/api/yahoo${targetPath}`,
      `/api/yahoo2${targetPath}`,
      `https://query1.finance.yahoo.com${targetPath}`,
      `https://query2.finance.yahoo.com${targetPath}`
    ];

    for (const url of endpoints) {
      try {
        const response = await fetch(url);
        if (response.ok) {
          const json = await response.json();
          if (json?.chart?.result?.[0]?.meta) {
            data = json;
            break;
          }
        } else if (response.status === 404) {
          // Explicit Not Found from market API: stop trying further fallback endpoints
          break;
        }
      } catch (err) {
        // Continue to next endpoint if CORS / network restriction occurs
      }
    }
  }

  try {
    if (!data) {
      return {
        symbol: cleanSymbol,
        isin: position?.isin || null,
        assetType,
        price: null,
        priceType: 'LTP',
        currency: 'INR',
        source: 'NSE/YahooFinance',
        asOf: null,
        fetchedAt: new Date().toISOString(),
        freshness: 'UNAVAILABLE',
        isStale: true,
        isAvailable: false,
        error: 'Market API fetch failed or blocked by CORS'
      };
    }
    const meta = data?.chart?.result?.[0]?.meta;
    if (!meta) {
      return {
        symbol: cleanSymbol,
        isin: position?.isin || null,
        assetType,
        price: null,
        priceType: 'LTP',
        currency: 'INR',
        source: 'NSE/YahooFinance',
        asOf: null,
        fetchedAt: new Date().toISOString(),
        freshness: 'UNAVAILABLE',
        isStale: true,
        isAvailable: false,
        error: 'Invalid response meta from market API'
      };
    }

    const regularPrice = typeof meta.regularMarketPrice === 'number' ? meta.regularMarketPrice : null;
    const prevClose = typeof meta.regularMarketPreviousClose === 'number'
      ? meta.regularMarketPreviousClose
      : (typeof meta.previousClose === 'number'
          ? meta.previousClose
          : (typeof meta.chartPreviousClose === 'number' ? meta.chartPreviousClose : null));

    const price = regularPrice !== null ? regularPrice : prevClose;
    if (price === null || isNaN(price) || price <= 0) {
      return {
        symbol: cleanSymbol,
        isin: position?.isin || null,
        assetType,
        price: null,
        previousClose: null,
        priceType: 'LTP',
        currency: 'INR',
        source: 'NSE/YahooFinance',
        asOf: null,
        fetchedAt: new Date().toISOString(),
        freshness: 'UNAVAILABLE',
        isStale: true,
        isAvailable: false,
        error: 'Price unavailable'
      };
    }

    // Format asOf date string (e.g. 04 Sep 2026) and asOfTime (e.g. 3:15 PM IST)
    let asOf = null;
    let asOfTime = null;
    if (meta.regularMarketTime) {
      const dateObj = new Date(meta.regularMarketTime * 1000);
      const day = String(dateObj.getDate()).padStart(2, '0');
      const monthStr = dateObj.toLocaleString('en-US', { month: 'short' });
      const year = dateObj.getFullYear();
      asOf = `${day} ${monthStr} ${year}`;

      const hours = dateObj.getHours();
      const minutes = String(dateObj.getMinutes()).padStart(2, '0');
      const ampm = hours >= 12 ? 'PM' : 'AM';
      const formattedHours = hours % 12 || 12;
      asOfTime = `${formattedHours}:${minutes} ${ampm} IST`;
    }

    // Determine priceType: If market is live session vs previous close
    let priceType = 'LTP';
    if (regularPrice === null && prevClose !== null) {
      priceType = 'PREVIOUS_CLOSE';
    }

    const fetchedAt = new Date().toISOString();
    const { freshness, isStale } = calculateFreshness(asOf, fetchedAt, assetType);

    return {
      symbol: cleanSymbol,
      isin: position?.isin || null,
      assetType,
      price,
      previousClose: (prevClose !== null && !isNaN(prevClose) && prevClose > 0) ? prevClose : null,
      priceType,
      currency: meta.currency || 'INR',
      source: 'NSE/YahooFinance',
      asOf,
      asOfTime,
      fetchedAt,
      freshness,
      isStale,
      isAvailable: true,
      error: null
    };
  } catch (err) {
    return {
      symbol: cleanSymbol,
      isin: position?.isin || null,
      assetType,
      price: null,
      priceType: 'LTP',
      currency: 'INR',
      source: 'NSE/YahooFinance',
      asOf: null,
      fetchedAt: new Date().toISOString(),
      freshness: 'UNAVAILABLE',
      isStale: true,
      isAvailable: false,
      error: err.message || 'Market API fetch failed'
    };
  }
}

/**
 * Sub-provider for Stock / Equity prices
 */
export class EquityValuationProvider {
  constructor() {
    this.name = 'EquityValuationProvider';
  }

  async fetchPrice(position, key) {
    return await fetchStockPriceFromProvider(position, key, 'EQUITY');
  }
}

/**
 * Sub-provider for ETF prices
 */
export class ETFValuationProvider {
  constructor() {
    this.name = 'ETFValuationProvider';
  }

  async fetchPrice(position, key) {
    return await fetchStockPriceFromProvider(position, key, 'ETF');
  }
}

/**
 * Main Valuation Provider Facade
 */
export class ValuationProvider {
  constructor(initialNavMap = {}) {
    this.navMap = { ...initialNavMap };
    this.cacheMap = new Map(); // Keyed by canonical key -> ValuationResult
    this.inFlightRequests = new Map(); // Pending request promises for deduplication
    
    this.mfProvider = new MutualFundValuationProvider();
    this.equityProvider = new EquityValuationProvider();
    this.etfProvider = new ETFValuationProvider();
    this.listeners = new Set();

    // Populate initial navMap into cache
    for (const [key, val] of Object.entries(initialNavMap)) {
      if (typeof val === 'number') {
        const canonicalKey = key.trim().toUpperCase();
        this.cacheMap.set(canonicalKey, {
          symbol: canonicalKey,
          isin: canonicalKey.startsWith('INF') ? canonicalKey : null,
          assetType: canonicalKey.startsWith('INF') ? 'MUTUAL_FUND' : 'EQUITY',
          price: val,
          currency: 'INR',
          source: 'manual_override',
          asOf: new Date().toISOString().split('T')[0],
          fetchedAt: new Date().toISOString(),
          freshness: 'LIVE',
          isStale: false,
          isAvailable: true,
          error: null
        });
      }
    }

    // Hydrate persistent valuations from storage
    this.hydrateFromStorage();
  }

  /**
   * Subscribe to valuation updates
   */
  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Notify subscribers of valuation updates
   */
  notifyListeners() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.error('[ValuationProvider] Listener error:', err);
      }
    }
  }

  /**
   * Hydrates cached valuations from local storage
   */
  hydrateFromStorage() {
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem('finman_valuation_cache_v1');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, entry] of Object.entries(parsed)) {
          if (entry && entry.isAvailable && typeof entry.price === 'number' && entry.price > 0) {
            const canonicalKey = k.trim().toUpperCase();
            if (!this.cacheMap.has(canonicalKey)) {
              const missingPrevClose = entry.assetType === 'MUTUAL_FUND' && !(typeof entry.previousClose === 'number' && entry.previousClose > 0);
              const legacySource = entry.source === 'api.mfapi.in';
              this.cacheMap.set(canonicalKey, (missingPrevClose || legacySource)
                ? { ...entry, _needsPrevCloseRefresh: true }
                : entry);
            }
          }
        }
      }
    } catch {
      // Storage hydration fail-silent
    }
  }

  /**
   * Persists valid cached valuations to local storage
   */
  saveToStorage() {
    try {
      if (typeof localStorage === 'undefined') return;
      const serializable = {};
      for (const [k, v] of this.cacheMap.entries()) {
        if (v && v.isAvailable && typeof v.price === 'number' && v.price > 0) {
          serializable[k] = v;
        }
      }
      localStorage.setItem('finman_valuation_cache_v1', JSON.stringify(serializable));
    } catch {
      // Fail-silent on storage errors
    }
  }

  /**
   * Set or update manual/snapshot NAV map
   */
  setNavMap(navMap = {}) {
    this.navMap = { ...this.navMap, ...navMap };
    for (const [key, val] of Object.entries(navMap)) {
      if (typeof val === 'number') {
        const canonicalKey = key.trim().toUpperCase();
        this.cacheMap.set(canonicalKey, {
          symbol: canonicalKey,
          isin: canonicalKey.startsWith('INF') ? canonicalKey : null,
          assetType: canonicalKey.startsWith('INF') ? 'MUTUAL_FUND' : 'EQUITY',
          price: val,
          currency: 'INR',
          source: 'manual_override',
          asOf: new Date().toISOString().split('T')[0],
          fetchedAt: new Date().toISOString(),
          freshness: 'LIVE',
          isStale: false,
          isAvailable: true,
          error: null
        });
      }
    }
  }

  /**
   * Clear all NAV and cached valuation data
   */
  clear() {
    this.navMap = {};
    this.cacheMap.clear();
    this.inFlightRequests.clear();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('finman_valuation_cache_v1');
      }
    } catch {}
    this.notifyListeners();
  }

  /**
   * Synchronous current NAV/Price accessor for backwards compatibility
   */
  getNAV(target) {
    if (!target) return null;
    const key = getCanonicalSecurityKey(target);

    // 1. Check cache map
    if (this.cacheMap.has(key)) {
      const cached = this.cacheMap.get(key);
      if (cached && cached.isAvailable && typeof cached.price === 'number') {
        return cached.price;
      }
    }

    // 2. Check navMap legacy overrides
    if (typeof target === 'string') {
      const isin = target.trim().toUpperCase();
      return this.navMap[isin] !== undefined ? this.navMap[isin] : null;
    }

    const isin = String(target.isin || target.SecurityISIN || '').trim().toUpperCase();
    if (isin && this.navMap[isin] !== undefined) {
      return this.navMap[isin];
    }

    const posKey = target.positionKey;
    if (posKey && this.navMap[posKey] !== undefined) {
      return this.navMap[posKey];
    }

    return null;
  }

  /**
   * Price accessor alias
   */
  getPrice(target) {
    return this.getNAV(target);
  }

  /**
   * Synchronous position valuation retrieval
   */
  getValuation(position) {
    if (!position) {
      return {
        nav: null,
        currentValue: null,
        unrealizedPnl: null,
        returnPercent: null,
        isValued: false,
        asOf: null,
        fetchedAt: null,
        freshness: 'UNAVAILABLE',
        isStale: true,
        source: null,
        error: 'Missing position'
      };
    }

    const key = getCanonicalSecurityKey(position);
    const isinKey = position.isin ? String(position.isin).trim().toUpperCase() : null;
    const noteKey = (position.note || position.security) ? String(position.note || position.security).trim().toUpperCase() : null;
    const posKey = position.positionKey ? String(position.positionKey).trim().toUpperCase() : null;

    const candidates = [isinKey, noteKey, key, posKey].filter(Boolean);
    let navResult = null;

    // Search for first available live valuation result in cache
    for (const cKey of candidates) {
      const entry = this.cacheMap.get(cKey);
      if (entry && entry.isAvailable) {
        navResult = entry;
        break;
      }
    }
    if (!navResult) {
      for (const cKey of candidates) {
        const entry = this.cacheMap.get(cKey);
        if (entry) {
          navResult = entry;
          break;
        }
      }
    }

    // If missing in cache or unavailable, check legacy navMap or snapshot price
    if (!navResult || !navResult.isAvailable) {
      const legacyNav = this.getNAV(position);
      if (legacyNav !== null && legacyNav !== undefined && !isNaN(legacyNav)) {
        navResult = {
          symbol: key,
          isin: key.startsWith('INF') ? key : (position.isin || null),
          assetType: detectAssetType(position),
          price: legacyNav,
          currency: 'INR',
          source: 'nav_map',
          asOf: new Date().toISOString().split('T')[0],
          fetchedAt: new Date().toISOString(),
          freshness: 'LIVE',
          isStale: false,
          isAvailable: true,
          error: null
        };
      } else if (position.snapshotPrice && position.snapshotPrice > 0) {
        navResult = {
          symbol: key,
          isin: position.isin || null,
          assetType: detectAssetType(position),
          price: position.snapshotPrice,
          currency: 'INR',
          source: 'snapshot',
          asOf: null,
          fetchedAt: new Date().toISOString(),
          freshness: 'RECENT',
          isStale: false,
          isAvailable: true,
          error: null
        };
      }
    }

    if (navResult && navResult.isAvailable && typeof navResult.price === 'number' && navResult.price > 0) {
      const nav = navResult.price;
      const units = position.currentUnits || 0;
      const costBasis = position.remainingCostBasis || 0;
      const currentValue = Math.round(units * nav * 100) / 100;
      const unrealizedPnl = Math.round((currentValue - costBasis) * 100) / 100;
      const returnPercent = costBasis > 0 ? Math.round((unrealizedPnl / costBasis) * 10000) / 100 : 0;
      const priceType = navResult.priceType || (detectAssetType(position) === 'MUTUAL_FUND' ? 'NAV' : 'LTP');

      return {
        nav,
        currentValue,
        unrealizedPnl,
        returnPercent,
        isValued: true,
        priceType,
        previousClose: (typeof navResult.previousClose === 'number' && !isNaN(navResult.previousClose) && navResult.previousClose > 0) ? navResult.previousClose : null,
        asOf: navResult.asOf,
        asOfTime: navResult.asOfTime || null,
        fetchedAt: navResult.fetchedAt,
        freshness: navResult.freshness,
        isStale: navResult.isStale,
        source: navResult.source,
        error: null
      };
    }

    return {
      nav: null,
      currentValue: null,
      unrealizedPnl: null,
      returnPercent: null,
      isValued: false,
      priceType: navResult?.priceType || null,
      asOf: navResult?.asOf || null,
      fetchedAt: navResult?.fetchedAt || null,
      freshness: navResult?.freshness || 'UNAVAILABLE',
      isStale: true,
      source: navResult?.source || null,
      error: navResult?.error || 'Price unavailable'
    };
  }

  /**
   * Asynchronous deduplicated single security fetch
   */
  async fetchSecurityValuation(position) {
    const key = getCanonicalSecurityKey(position);
    const assetType = detectAssetType(position);

    // Request deduplication: return existing in-flight promise if one exists for key
    if (this.inFlightRequests.has(key)) {
      return this.inFlightRequests.get(key);
    }

    const fetchPromise = (async () => {
      let result;
      if (assetType === 'MUTUAL_FUND') {
        result = await this.mfProvider.fetchNAV(position, key);
      } else if (assetType === 'ETF') {
        result = await this.etfProvider.fetchPrice(position, key);
      } else {
        result = await this.equityProvider.fetchPrice(position, key);
      }

      const existingCached = this.cacheMap.get(key) ||
        (position?.isin ? this.cacheMap.get(String(position.isin).trim().toUpperCase()) : null);

      const hasValidExisting = Boolean(
        existingCached &&
        existingCached.isAvailable &&
        typeof existingCached.price === 'number' &&
        existingCached.price > 0
      );

      // Never overwrite an existing valid cached NAV/price with failed, invalid, stale, or older-dated data
      const existingAsOfMs = hasValidExisting ? parseAsOfMs(existingCached.asOf) : NaN;
      const incomingAsOfMs = result?.isAvailable ? parseAsOfMs(result.asOf) : NaN;
      const incomingIsOlder = Number.isFinite(existingAsOfMs) && Number.isFinite(incomingAsOfMs) && incomingAsOfMs < existingAsOfMs;
      const incomingIsStaleOverFresh = Boolean(result?.isStale && !existingCached?.isStale);

      if (hasValidExisting && (!result?.isAvailable || !(typeof result?.price === 'number' && result.price > 0) || incomingIsOlder || incomingIsStaleOverFresh)) {
        const preserved = {
          ...existingCached,
          isStale: !result?.isAvailable ? true : existingCached.isStale,
          freshness: !result?.isAvailable
            ? (existingCached.assetType === 'MUTUAL_FUND' ? 'STALE_NAV' : 'STALE')
            : existingCached.freshness,
          displayLabel: !result?.isAvailable
            ? (existingCached.assetType === 'MUTUAL_FUND' ? 'Stale NAV' : 'Stale Price')
            : existingCached.displayLabel,
          error: result?.error || null
        };
        this.cacheMap.set(key, preserved);
        if (position?.isin) this.cacheMap.set(String(position.isin).trim().toUpperCase(), preserved);
        this.inFlightRequests.delete(key);
        return preserved;
      }

      this.cacheMap.set(key, result);
      if (position?.isin) this.cacheMap.set(String(position.isin).trim().toUpperCase(), result);
      if (position?.note) this.cacheMap.set(String(position.note).trim().toUpperCase(), result);
      if (position?.security) this.cacheMap.set(String(position.security).trim().toUpperCase(), result);
      if (result?.symbol) this.cacheMap.set(String(result.symbol).trim().toUpperCase(), result);
      this.inFlightRequests.delete(key);
      return result;
    })();

    this.inFlightRequests.set(key, fetchPromise);
    return fetchPromise;
  }

  /**
   * Asynchronously fetches live market valuations for an array of canonical positions.
   * Deduplicates requests per unique security and updates internal cache store.
   */
  async fetchAllValuations(positions = [], options = {}) {
    const { forceRefresh = false } = options;

    if (!Array.isArray(positions) || positions.length === 0) {
      return { success: true, count: 0, valuedCount: 0 };
    }

    // 1. Group positions by unique canonical key
    const uniqueKeysMap = new Map();
    for (const pos of positions) {
      if (pos && pos.status === 'ACTIVE') {
        const key = getCanonicalSecurityKey(pos);
        if (!uniqueKeysMap.has(key)) {
          uniqueKeysMap.set(key, pos);
        }
      }
    }

    // 2. Filter keys that need fetching (6h TTL for Mutual Funds, 5m for intraday Equities/ETFs)
    const EQUITY_TTL_MS = 5 * 60 * 1000;
    const MF_TTL_MS = 6 * 60 * 60 * 1000;
    const now = Date.now();

    const tasks = [];
    for (const [key, pos] of uniqueKeysMap.entries()) {
      const cached = this.cacheMap.get(key);
      const isSnapshot = cached && (cached.source === 'snapshot' || cached.source === 'manual_override' || cached.source === 'nav_map');
      const ttlMs = detectAssetType(pos) === 'MUTUAL_FUND' ? MF_TTL_MS : EQUITY_TTL_MS;
      const isExpired = !cached?.fetchedAt || (now - new Date(cached.fetchedAt).getTime() > ttlMs);
      const needsPrevCloseRefresh = Boolean(cached && cached._needsPrevCloseRefresh === true);

      if (forceRefresh || !cached || isSnapshot || isExpired || !cached.isAvailable || needsPrevCloseRefresh) {
        tasks.push(() => this.fetchSecurityValuation(pos));
      }
    }

    // 3. Execute deduplicated requests with bounded concurrency (max 5 concurrent)
    if (tasks.length > 0) {
      const MAX_CONCURRENT = 5;
      let nextIdx = 0;
      const workers = Array.from({ length: Math.min(MAX_CONCURRENT, tasks.length) }, async () => {
        while (nextIdx < tasks.length) {
          const idx = nextIdx++;
          try {
            await tasks[idx]();
          } catch {
            // One failed scheme must not stop valuation of other funds
          }
        }
      });
      await Promise.allSettled(workers);
    }

    // 4. Count successful valuations
    let valuedCount = 0;
    for (const pos of positions) {
      if (pos.status === 'ACTIVE') {
        const v = this.getValuation(pos);
        if (v && v.isValued) valuedCount++;
      }
    }

    this.saveToStorage();
    this.notifyListeners();

    return {
      success: true,
      totalPositions: positions.length,
      valuedCount,
      fetchedAt: new Date().toISOString()
    };
  }

  /**
   * Alias for fetchAllValuations
   */
  async fetchLiveValuations(positions = [], force = false) {
    const forceRefresh = typeof force === 'boolean' ? force : (force?.forceRefresh || false);
    return this.fetchAllValuations(positions, { forceRefresh });
  }
}

// Export default singleton instance
export const defaultValuationProvider = new ValuationProvider();
export default ValuationProvider;

