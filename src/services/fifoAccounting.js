/**
 * fifoAccounting.js — Deterministic FIFO Investment Lot Accounting Engine
 *
 * Derives purchase lots from BUY-side investment transactions, allocates SELL quantities
 * chronologically (First-In, First-Out), tracks remaining lot quantity and acquisition cost
 * without storing independently mutable lot balances, and persists `investment_lot_allocations`.
 */

import { getDB } from '../database/db.js';
import { resolveSecurity } from '../utils/securityResolution.js';

const ISIN_REGEX = /^[A-Z]{2}[A-Z0-9]{10}$/;
export const isValidISIN = (val) => ISIN_REGEX.test(String(val || '').trim().toUpperCase());

export const QTY_EPSILON = 1e-6;
export const MONEY_EPSILON = 1e-4;

export const roundMoney = (val, decimals = 2) => {
  const factor = Math.pow(10, decimals);
  return Math.round(((Number(val) || 0) + Number.EPSILON) * factor) / factor;
};

export const roundQty = (val, decimals = 6) => {
  const factor = Math.pow(10, decimals);
  return Math.round(((Number(val) || 0) + Number.EPSILON) * factor) / factor;
};

const BUY_TYPES = new Set(['BUY', 'BUY_RECON', 'OPENING_LOT', 'BONUS']);
const ADJUSTMENT_TYPES = new Set(['UNIT_ADJUSTMENT', 'SPLIT', 'STOCK_SPLIT', 'CONSOLIDATION']);

/**
 * Normalizes DD/MM/YYYY or YYYY-MM-DD date strings into comparable epoch milliseconds.
 */
export function parseInvestmentDateMs(dateStr, timeStr = '', createdAt = '') {
  const s = String(dateStr || '').trim();
  let dateMs = 0;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
    const [dd, mm, yyyy] = s.split('/');
    dateMs = Date.parse(`${yyyy}-${mm}-${dd}T00:00:00Z`) || 0;
  } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    dateMs = Date.parse(`${s.slice(0, 10)}T00:00:00Z`) || 0;
  } else if (s) {
    const parsed = Date.parse(s);
    dateMs = Number.isNaN(parsed) ? 0 : parsed;
  }

  let timeMs = 0;
  const tm = String(timeStr || '').trim();
  if (/^\d{1,2}:\d{2}/.test(tm)) {
    const [hh, min] = tm.split(':').map(n => parseInt(n, 10) || 0);
    timeMs = (hh * 3600 + min * 60) * 1000;
  }

  const createdMs = createdAt ? (Date.parse(createdAt) || 0) : 0;
  return { dateMs, timeMs, createdMs };
}

/**
 * Extracts explicit linked charge transaction map: parentTxnId -> sum of linked CHARGE INR.
 * Never guesses by approximate date or amount; uses explicit split_group_id or #inv_charge:<id> tag.
 */
export function buildExplicitChargeMap(transactions = []) {
  const chargeByParentId = new Map();
  for (const t of transactions) {
    if (!t) continue;
    const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
    const splitId = String(t.split_group_id || '').trim();
    const tags = String(t.Tags || t.tags || '');

    let parentId = null;
    if (splitId.startsWith('inv_charge_')) {
      parentId = splitId.slice('inv_charge_'.length);
    } else {
      const m = tags.match(/#inv_charge:([A-Za-z0-9_-]+)/);
      if (m) parentId = m[1];
    }

    if (!parentId) continue;
    if (invType && invType !== 'CHARGE' && !splitId.startsWith('inv_charge_')) continue;

    const amt = Math.abs(parseFloat(t.INR ?? t.inr ?? t.TradeValue ?? t.trade_value ?? t.Amount ?? t.amount ?? 0) || 0);
    if (amt > 0) {
      chargeByParentId.set(parentId, roundMoney((chargeByParentId.get(parentId) || 0) + amt));
    }
  }
  return chargeByParentId;
}

/**
 * Computes canonical position key for FIFO lot pooling.
 * Segregates by investmentAccount, subAccount/brokerage, ISIN (when present) or symbol, and ownership.
 */
export function getFifoPositionKey(t) {
  const invAcct = String(
    t.InvestmentAccount || t.investment_account ||
    (String(t.InvestmentTransactionType || t.investment_transaction_type || '').toUpperCase() === 'SELL'
      ? (t.FromAccount || t.from_account || t.Account || t.account)
      : (t.ToAccount || t.to_account || t.Account || t.account || t.Category || t.category)) ||
    ''
  ).trim().toLowerCase();

  const subAcct = String(
    t.Brokerage || t.brokerage || t.SubAccount || t.sub_account ||
    t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || ''
  ).trim().toLowerCase();

  const isinRaw = String(t.SecurityISIN || t.security_isin || '').trim().toUpperCase();
  const isin = isValidISIN(isinRaw) ? isinRaw : '';
  const symbol = String(t.SecuritySymbol || t.security_symbol || t.Note || t.note || '').trim().toUpperCase();
  const assetId = isin ? `ISIN:${isin}` : `SYM:${symbol}`;

  const tags = String(t.Tags || t.tags || '');
  const ownerMatch = tags.match(/Ownership:(EXTERNAL|PERSONAL)/i);
  const owner = (t.OwnershipTag || t.ownership_tag || (ownerMatch ? ownerMatch[1] : 'PERSONAL')).toUpperCase();

  return `${invAcct}|${subAcct}|${assetId}|${owner}`;
}

function resolveBuyAcquisitionCost(t, explicitChargeMap) {
  const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
  if (invType === 'BONUS') return 0;

  const qty = Math.abs(parseFloat(t.Quantity ?? t.quantity ?? t.PositionQuantityChange ?? t.position_qty_change ?? 0) || 0);
  const unitPrice = parseFloat(t.UnitPrice ?? t.unit_price ?? 0) || 0;
  const rawTradeVal = parseFloat(t.TradeValue ?? t.trade_value ?? t.INR ?? t.inr ?? 0) || 0;
  const tradeVal = rawTradeVal > 0 ? rawTradeVal : roundMoney(qty * unitPrice);

  const explicitCharges = explicitChargeMap.get(t.id || t._id || t.ID) || 0;
  const inlineCharges = parseFloat(t.TotalCharges ?? t.total_charges ?? 0) || 0;
  const rawCostBasis = parseFloat(t.CostBasis ?? t.cost_basis ?? 0) || 0;
  const actualAmt = parseFloat(t.ActualAmount ?? t.actual_amount ?? 0) || 0;
  const mode = String(t.SettlementMode || t.settlement_mode || 'ACTUAL').toUpperCase();

  // If cost_basis was already stored with charges included, do NOT add explicitCharges a second time
  if (rawCostBasis > 0) {
    if (inlineCharges > 0 || rawCostBasis > tradeVal + MONEY_EPSILON) {
      return roundMoney(rawCostBasis);
    }
    // rawCostBasis equals tradeVal and inlineCharges == 0: add explicit linked charge once if present
    return roundMoney(rawCostBasis + explicitCharges);
  }

  if (mode === 'ACTUAL' && actualAmt > 0) {
    return roundMoney(actualAmt);
  }

  const effectiveCharges = inlineCharges > 0 ? inlineCharges : explicitCharges;
  return roundMoney(tradeVal + effectiveCharges);
}

function resolveSellNetProceeds(t, explicitChargeMap) {
  const qty = Math.abs(parseFloat(t.Quantity ?? t.quantity ?? t.PositionQuantityChange ?? t.position_qty_change ?? 0) || 0);
  const unitPrice = parseFloat(t.UnitPrice ?? t.unit_price ?? 0) || 0;
  const rawTradeVal = parseFloat(t.TradeValue ?? t.trade_value ?? t.INR ?? t.inr ?? 0) || 0;
  const tradeVal = rawTradeVal > 0 ? rawTradeVal : roundMoney(qty * unitPrice);

  const explicitCharges = explicitChargeMap.get(t.id || t._id || t.ID) || 0;
  const inlineCharges = parseFloat(t.TotalCharges ?? t.total_charges ?? 0) || 0;
  const effectiveCharges = inlineCharges > 0 ? inlineCharges : explicitCharges;
  const actualAmt = parseFloat(t.ActualAmount ?? t.actual_amount ?? 0) || 0;
  const mode = String(t.SettlementMode || t.settlement_mode || 'ACTUAL').toUpperCase();

  if (mode === 'ACTUAL' && actualAmt > 0) {
    return { grossProceeds: tradeVal, sellCharges: Math.max(0, roundMoney(tradeVal - actualAmt)), netProceeds: roundMoney(actualAmt) };
  }
  return {
    grossProceeds: tradeVal,
    sellCharges: roundMoney(effectiveCharges),
    netProceeds: roundMoney(Math.max(0, tradeVal - effectiveCharges))
  };
}

/**
 * Computes complete deterministic FIFO lot state, allocations, and anomalies from transactions.
 */
export function computeFifoStateForTransactions(transactions = [], options = {}) {
  const excludeSellId = options.excludeSellId || null;
  const asOfDateMs = options.asOfDate ? parseInvestmentDateMs(options.asOfDate).dateMs : 0;
  const explicitChargeMap = buildExplicitChargeMap(transactions);

  const eligible = [];
  for (const t of transactions) {
    if (!t) continue;
    const id = t.id || t._id || t.ID;
    if (!id) continue;
    if (excludeSellId && id === excludeSellId) continue;

    const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
    if (!invType || invType === 'CHARGE' || invType === 'DIVIDEND' || invType === 'FUNDING' || invType === 'WITHDRAWAL' || invType === 'REALIZED_PNL' || invType === 'POSITION_STATUS') {
      continue;
    }
    if (!BUY_TYPES.has(invType) && invType !== 'SELL' && !ADJUSTMENT_TYPES.has(invType)) continue;

    const qty = Math.abs(parseFloat(t.Quantity ?? t.quantity ?? t.PositionQuantityChange ?? t.position_qty_change ?? 0) || 0);
    if (qty <= QTY_EPSILON && !ADJUSTMENT_TYPES.has(invType)) continue;

    const timing = parseInvestmentDateMs(t.Date || t.date, t.Time || t.time, t.created_at);
    if (asOfDateMs > 0 && timing.dateMs > asOfDateMs) continue;
    eligible.push({
      txn: t,
      id,
      invType,
      qty,
      timing,
      positionKey: getFifoPositionKey(t)
    });
  }

  // Deterministic chronological sort: date -> time -> created_at -> BUY before SELL -> id
  eligible.sort((a, b) => {
    if (a.timing.dateMs !== b.timing.dateMs) return a.timing.dateMs - b.timing.dateMs;
    if (a.timing.timeMs !== b.timing.timeMs) return a.timing.timeMs - b.timing.timeMs;
    if (a.timing.createdMs !== b.timing.createdMs) return a.timing.createdMs - b.timing.createdMs;
    const rank = (tp) => (BUY_TYPES.has(tp) ? 0 : (ADJUSTMENT_TYPES.has(tp) ? 1 : 2));
    if (rank(a.invType) !== rank(b.invType)) return rank(a.invType) - rank(b.invType);
    return String(a.id).localeCompare(String(b.id));
  });

  const groups = new Map();
  for (const item of eligible) {
    if (!groups.has(item.positionKey)) {
      const t = item.txn;
      const invAcct = String(
        t.InvestmentAccount || t.investment_account ||
        (item.invType === 'SELL' ? (t.FromAccount || t.from_account || t.Account || t.account) : (t.ToAccount || t.to_account || t.Account || t.account)) || ''
      ).trim();
      const subAcct = String(t.Brokerage || t.brokerage || t.SubAccount || t.sub_account || '').trim();
      groups.set(item.positionKey, {
        positionKey: item.positionKey,
        investmentAccount: invAcct,
        subAccount: subAcct,
        securitySymbol: String(t.SecuritySymbol || t.security_symbol || t.Note || t.note || '').trim(),
        securityDisplayName: String(t.SecurityDisplayName || t.security_display_name || t.SecuritySymbol || t.security_symbol || t.Note || t.note || '').trim(),
        securityISIN: String(t.SecurityISIN || t.security_isin || '').trim().toUpperCase(),
        items: []
      });
    }
    groups.get(item.positionKey).items.push(item);
  }

  const allocations = [];
  const sellResultsById = new Map();
  const positionSummaries = new Map();
  const anomalies = [];

  for (const [posKey, group] of groups.entries()) {
    const lots = [];
    let totalBuyQuantity = 0;
    let totalSellQuantity = 0;
    let totalRealizedPnl = 0;
    let totalSellCostBasis = 0;

    for (const item of group.items) {
      const { txn: t, id, invType, qty } = item;

      if (BUY_TYPES.has(invType)) {
        const acqCost = resolveBuyAcquisitionCost(t, explicitChargeMap);
        totalBuyQuantity += qty;
        lots.push({
          buyTransactionId: id,
          date: t.Date || t.date || '',
          originalQuantity: roundQty(qty),
          remainingQuantity: roundQty(qty),
          originalCostBasis: roundMoney(acqCost),
          remainingCostBasis: roundMoney(acqCost),
          unitCost: qty > 0 ? roundMoney(acqCost / qty, 6) : 0
        });
      } else if (ADJUSTMENT_TYPES.has(invType)) {
        // Corporate action unit adjustment (e.g., split/bonus adjustment): scale remaining lot units proportionally, keeping cost invariant
        const signedChange = parseFloat(t.PositionQuantityChange ?? t.position_qty_change ?? qty) || 0;
        const currentRemaining = lots.reduce((s, l) => s + l.remainingQuantity, 0);
        if (currentRemaining > QTY_EPSILON && signedChange !== 0) {
          const factor = (currentRemaining + signedChange) / currentRemaining;
          if (factor > 0) {
            for (const lot of lots) {
              if (lot.remainingQuantity > QTY_EPSILON) {
                lot.remainingQuantity = roundQty(lot.remainingQuantity * factor);
                lot.unitCost = lot.remainingQuantity > QTY_EPSILON ? roundMoney(lot.remainingCostBasis / lot.remainingQuantity, 6) : 0;
              }
            }
          }
        }
      } else if (invType === 'SELL') {
        totalSellQuantity += qty;
        const { grossProceeds, sellCharges, netProceeds } = resolveSellNetProceeds(t, explicitChargeMap);
        const sellUnitPrice = parseFloat(t.UnitPrice ?? t.unit_price ?? 0) || (qty > 0 ? roundMoney(grossProceeds / qty, 4) : 0);

        let remainingToAllocate = qty;
        let allocatedCostForSell = 0;
        let allocatedQtyForSell = 0;
        const sellAllocs = [];

        for (let i = 0; i < lots.length; i++) {
          const lot = lots[i];
          if (lot.remainingQuantity <= QTY_EPSILON) continue;
          if (remainingToAllocate <= QTY_EPSILON) break;

          const isFullLotExhaustion = remainingToAllocate >= lot.remainingQuantity - QTY_EPSILON;
          const consumeQty = isFullLotExhaustion ? lot.remainingQuantity : roundQty(remainingToAllocate);
          const consumeCost = isFullLotExhaustion
            ? lot.remainingCostBasis
            : roundMoney((consumeQty / lot.remainingQuantity) * lot.remainingCostBasis);

          lot.remainingQuantity = roundQty(Math.max(0, lot.remainingQuantity - consumeQty));
          lot.remainingCostBasis = roundMoney(Math.max(0, lot.remainingCostBasis - consumeCost));

          allocatedQtyForSell += consumeQty;
          allocatedCostForSell += consumeCost;
          remainingToAllocate = roundQty(Math.max(0, remainingToAllocate - consumeQty));

          const shareOfProceeds = qty > 0 ? roundMoney((consumeQty / qty) * netProceeds) : 0;
          const allocPnl = roundMoney(shareOfProceeds - consumeCost);

          const allocRecord = {
            id: `alloc_${id}_${lot.buyTransactionId}_${i}`,
            position_key: posKey,
            buy_transaction_id: lot.buyTransactionId,
            sell_transaction_id: id,
            investment_account: group.investmentAccount,
            sub_account: group.subAccount,
            security_symbol: group.securitySymbol,
            security_isin: group.securityISIN,
            allocated_quantity: roundQty(consumeQty),
            allocated_cost_basis: roundMoney(consumeCost),
            buy_unit_cost: lot.unitCost,
            sell_unit_price: sellUnitPrice,
            sell_proceeds: shareOfProceeds,
            realized_pnl: allocPnl,
            allocation_order: sellAllocs.length + 1
          };
          allocations.push(allocRecord);
          sellAllocs.push(allocRecord);
        }

        const unallocatedQty = roundQty(Math.max(0, remainingToAllocate));
        if (unallocatedQty > QTY_EPSILON) {
          anomalies.push({
            type: 'OVERSOLD_OR_MISSING_LOT',
            positionKey: posKey,
            sellTransactionId: id,
            securitySymbol: group.securitySymbol,
            securityISIN: group.securityISIN,
            sellQuantity: qty,
            allocatedQuantity: roundQty(allocatedQtyForSell),
            unallocatedQuantity: unallocatedQty
          });
        }

        allocatedCostForSell = roundMoney(allocatedCostForSell);
        const realizedPnl = unallocatedQty <= QTY_EPSILON
          ? roundMoney(netProceeds - allocatedCostForSell)
          : roundMoney((parseFloat(t.RealizedPnl ?? t.realized_pnl ?? 0) || (allocatedCostForSell > 0 ? netProceeds - allocatedCostForSell : 0)));

        totalSellCostBasis += allocatedCostForSell;
        totalRealizedPnl += realizedPnl;

        sellResultsById.set(id, {
          sellTransactionId: id,
          positionKey: posKey,
          sellQuantity: qty,
          allocatedQuantity: roundQty(allocatedQtyForSell),
          unallocatedQuantity: unallocatedQty,
          allocatedCostBasis: allocatedCostForSell,
          grossProceeds,
          sellCharges,
          netProceeds,
          realizedPnl,
          allocations: sellAllocs
        });
      }
    }

    const availableQuantity = roundQty(lots.reduce((s, l) => s + l.remainingQuantity, 0));
    const remainingCostBasis = roundMoney(lots.reduce((s, l) => s + l.remainingCostBasis, 0));
    const averageAcquisitionCost = availableQuantity > QTY_EPSILON ? roundMoney(remainingCostBasis / availableQuantity, 4) : 0;

    positionSummaries.set(posKey, {
      positionKey: posKey,
      investmentAccount: group.investmentAccount,
      subAccount: group.subAccount,
      securitySymbol: group.securitySymbol,
      securityDisplayName: group.securityDisplayName,
      securityISIN: group.securityISIN,
      availableQuantity,
      remainingCostBasis,
      averageAcquisitionCost,
      totalBuyQuantity: roundQty(totalBuyQuantity),
      totalSellQuantity: roundQty(totalSellQuantity),
      totalSellCostBasis: roundMoney(totalSellCostBasis),
      totalRealizedPnl: roundMoney(totalRealizedPnl),
      lots
    });
  }

  return {
    allocations,
    sellResultsById,
    positionSummaries,
    anomalies
  };
}

/**
 * Returns holdings with positive available quantity for a given investment account (and optional subAccount).
 */
export function getAvailableHoldingsForAccount(transactions = [], investmentAccount = '', subAccount = '') {
  const state = computeFifoStateForTransactions(transactions);
  const normAcct = String(investmentAccount || '').trim().toLowerCase();
  const normSub = String(subAccount || '').trim().toLowerCase();

  const results = [];
  for (const pos of state.positionSummaries.values()) {
    if (pos.availableQuantity <= QTY_EPSILON) continue;
    if (normAcct && String(pos.investmentAccount || '').trim().toLowerCase() !== normAcct) continue;
    if (normSub && String(pos.subAccount || '').trim().toLowerCase() !== normSub) continue;
    results.push(pos);
  }
  return results.sort((a, b) => a.securitySymbol.localeCompare(b.securitySymbol));
}

/**
 * Shared canonical holdings resolver used by both Portfolio EXIT/SELL and Transactions SELL.
 * Strictly isolates by investmentAccount, subAccount/platform, ownershipTag, and ISIN (never merging distinct ISINs).
 */
export function resolveFifoHoldingPosition({
  transactions = [],
  investmentAccount = '',
  subAccount = '',
  securitySymbol = '',
  securityDisplayName = '',
  securityISIN = '',
  ownershipTag = 'PERSONAL',
  folioNumber = '',
  asOfDate = null,
  excludeSellId = null,
  precomputedState = null
}) {
  const state = precomputedState || computeFifoStateForTransactions(transactions, { excludeSellId, asOfDate });
  const normAcct = String(investmentAccount || '').trim().toLowerCase();
  const normSub = String(subAccount || '').trim().toLowerCase();
  const rawIsin = String(securityISIN || '').trim().toUpperCase();
  const normIsin = isValidISIN(rawIsin) ? rawIsin : '';
  const normSym = String(securitySymbol || '').trim().toUpperCase();
  const normDisp = String(securityDisplayName || '').trim().toUpperCase();
  const normOwner = (String(ownershipTag || 'PERSONAL').toUpperCase() === 'EXTERNAL') ? 'EXTERNAL' : 'PERSONAL';
  const normFolio = String(folioNumber || '').trim().toUpperCase();

  const targetKey = getFifoPositionKey({
    InvestmentAccount: investmentAccount,
    Brokerage: subAccount,
    SecuritySymbol: securitySymbol,
    SecurityISIN: normIsin,
    OwnershipTag: normOwner,
    InvestmentTransactionType: 'SELL'
  });

  const exactPos = state.positionSummaries.get(targetKey);
  if (exactPos) {
    return { position: exactPos, positionKey: exactPos.positionKey, state };
  }

  // Canonical fallback strictly within same account, subAccount, and ownership
  const secResolved = resolveSecurity(securitySymbol || securityDisplayName || '');
  const resolvedSym = String(secResolved?.symbol || '').trim().toUpperCase();
  const resolvedIsin = isValidISIN(secResolved?.isin) ? String(secResolved.isin).trim().toUpperCase() : '';

  const candidates = [];
  for (const pos of state.positionSummaries.values()) {
    if (normAcct && String(pos.investmentAccount || '').trim().toLowerCase() !== normAcct) continue;
    if (normSub && String(pos.subAccount || '').trim().toLowerCase() !== normSub) continue;
    const posOwner = pos.positionKey.endsWith('|EXTERNAL') ? 'EXTERNAL' : 'PERSONAL';
    if (posOwner !== normOwner) continue;

    const posIsin = isValidISIN(pos.securityISIN) ? String(pos.securityISIN).trim().toUpperCase() : '';
    const posSym = String(pos.securitySymbol || '').trim().toUpperCase();
    const posDisp = String(pos.securityDisplayName || '').trim().toUpperCase();

    // Never merge two different valid ISINs
    if (normIsin && posIsin && normIsin !== posIsin) continue;

    let score = 0;
    if (normIsin && posIsin && normIsin === posIsin) score = 100;
    else if (resolvedIsin && posIsin && resolvedIsin === posIsin) score = 95;
    else if (normSym && (posSym === normSym || posDisp === normSym)) score = 80;
    else if (normDisp && (posSym === normDisp || posDisp === normDisp)) score = 75;
    else if (resolvedSym && (posSym === resolvedSym || posDisp === resolvedSym)) score = 70;

    if (score > 0) {
      if (normFolio && pos.folioNumber && String(pos.folioNumber).toUpperCase() === normFolio) {
        score += 5;
      }
      candidates.push({ pos, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.pos.availableQuantity - a.pos.availableQuantity);
  const matched = candidates[0]?.pos || null;
  return {
    position: matched,
    positionKey: matched ? matched.positionKey : targetKey,
    state
  };
}

/**
 * Previews FIFO allocation, cost basis, realized P&L, and post-sale remaining balances for a proposed SELL.
 */
export function previewFifoSell({
  transactions = [],
  investmentAccount = '',
  subAccount = '',
  securitySymbol = '',
  securityDisplayName = '',
  securityISIN = '',
  ownershipTag = 'PERSONAL',
  folioNumber = '',
  asOfDate = null,
  sellQuantity = 0,
  sellUnitPrice = 0,
  sellTradeValue = 0,
  sellCharges = 0,
  settlementMode = 'ACTUAL',
  actualAmount = 0,
  excludeSellId = null
}) {
  const qty = Number(sellQuantity) || 0;
  const { position: pos, positionKey: targetKey } = resolveFifoHoldingPosition({
    transactions,
    investmentAccount,
    subAccount,
    securitySymbol,
    securityDisplayName,
    securityISIN,
    ownershipTag,
    folioNumber,
    asOfDate,
    excludeSellId
  });
  const availableQty = pos ? pos.availableQuantity : 0;
  const remainingCostBefore = pos ? pos.remainingCostBasis : 0;
  const avgCost = pos ? pos.averageAcquisitionCost : 0;

  if (qty <= QTY_EPSILON) {
    return {
      valid: false,
      error: 'INVALID_QUANTITY',
      message: 'Sale quantity must be greater than zero.',
      positionKey: targetKey,
      availableQuantityBeforeSale: availableQty,
      remainingCostBasisBeforeSale: remainingCostBefore,
      averageAcquisitionCost: avgCost,
      allocatedCostBasis: 0,
      estimatedRealizedPnl: 0,
      remainingQuantityAfterSale: availableQty,
      remainingCostBasisAfterSale: remainingCostBefore,
      allocations: []
    };
  }

  if (!pos || qty > availableQty + QTY_EPSILON) {
    return {
      valid: false,
      error: 'INSUFFICIENT_HOLDINGS',
      message: `Cannot sell ${roundQty(qty)} units; only ${roundQty(availableQty)} units available in ${investmentAccount || 'account'}.`,
      positionKey: targetKey,
      availableQuantityBeforeSale: availableQty,
      remainingCostBasisBeforeSale: remainingCostBefore,
      averageAcquisitionCost: avgCost,
      allocatedCostBasis: 0,
      estimatedRealizedPnl: 0,
      remainingQuantityAfterSale: availableQty,
      remainingCostBasisAfterSale: remainingCostBefore,
      allocations: []
    };
  }

  let toAllocate = qty;
  let allocatedCostBasis = 0;
  const allocs = [];

  for (const lot of pos.lots) {
    if (lot.remainingQuantity <= QTY_EPSILON) continue;
    if (toAllocate <= QTY_EPSILON) break;

    const isFull = toAllocate >= lot.remainingQuantity - QTY_EPSILON;
    const consumeQty = isFull ? lot.remainingQuantity : roundQty(toAllocate);
    const consumeCost = isFull
      ? lot.remainingCostBasis
      : roundMoney((consumeQty / lot.remainingQuantity) * lot.remainingCostBasis);

    allocatedCostBasis += consumeCost;
    toAllocate = roundQty(Math.max(0, toAllocate - consumeQty));
    allocs.push({
      buyTransactionId: lot.buyTransactionId,
      date: lot.date,
      allocatedQuantity: roundQty(consumeQty),
      allocatedCostBasis: roundMoney(consumeCost),
      unitCost: lot.unitCost
    });
  }

  allocatedCostBasis = roundMoney(allocatedCostBasis);
  const grossTradeVal = (Number(sellTradeValue) || 0) > 0
    ? Number(sellTradeValue)
    : roundMoney(qty * (Number(sellUnitPrice) || 0));
  const mode = String(settlementMode || 'ACTUAL').toUpperCase();
  const netProceeds = (mode === 'ACTUAL' && (Number(actualAmount) || 0) > 0)
    ? roundMoney(actualAmount)
    : roundMoney(Math.max(0, grossTradeVal - (Number(sellCharges) || 0)));
  const estimatedRealizedPnl = roundMoney(netProceeds - allocatedCostBasis);
  const remainingQuantityAfterSale = roundQty(Math.max(0, availableQty - qty));
  const remainingCostBasisAfterSale = remainingQuantityAfterSale <= QTY_EPSILON
    ? 0
    : roundMoney(Math.max(0, remainingCostBefore - allocatedCostBasis));

  return {
    valid: true,
    error: null,
    message: null,
    positionKey: targetKey,
    availableQuantityBeforeSale: availableQty,
    remainingCostBasisBeforeSale: remainingCostBefore,
    averageAcquisitionCost: avgCost,
    allocatedCostBasis,
    netProceeds,
    estimatedRealizedPnl,
    remainingQuantityAfterSale,
    remainingCostBasisAfterSale,
    allocations: allocs
  };
}

/**
 * Persists deterministically recomputed FIFO allocations into `investment_lot_allocations`.
 */
export async function recomputeAndPersistAllocations(dbInstance = null, transactions = []) {
  const db = dbInstance || getDB();
  const nowIso = new Date().toISOString();
  const state = computeFifoStateForTransactions(transactions);
  const rows = state.allocations.map(a => ({ ...a, created_at: nowIso, updated_at: nowIso }));

  if (typeof db.batchReplace === 'function') {
    await db.batchReplace('investment_lot_allocations', rows);
  } else {
    await db.run('DELETE FROM investment_lot_allocations');
    for (const r of rows) {
      await db.run(
        `INSERT OR REPLACE INTO investment_lot_allocations (
          id, position_key, buy_transaction_id, sell_transaction_id,
          investment_account, sub_account, security_symbol, security_isin,
          allocated_quantity, allocated_cost_basis, buy_unit_cost, sell_unit_price,
          sell_proceeds, realized_pnl, allocation_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          r.id, r.position_key, r.buy_transaction_id, r.sell_transaction_id,
          r.investment_account, r.sub_account, r.security_symbol, r.security_isin,
          r.allocated_quantity, r.allocated_cost_basis, r.buy_unit_cost, r.sell_unit_price,
          r.sell_proceeds, r.realized_pnl, r.allocation_order, r.created_at, r.updated_at
        ]
      );
    }
  }

  return {
    allocationCount: rows.length,
    positionCount: state.positionSummaries.size,
    anomalies: state.anomalies,
    state
  };
}

export async function getLotAllocations(dbInstance = null) {
  const db = dbInstance || getDB();
  const res = await db.query('SELECT * FROM investment_lot_allocations').catch(() => ({ values: [] }));
  return res.values || [];
}

/**
 * Stage 6: Safe, repeatable historical migration & audit report.
 * Does NOT mutate historical transaction values; reconstructs `investment_lot_allocations`
 * and reports any oversold/missing-lot or missing-cost anomalies.
 */
export async function runHistoricalFifoMigrationAudit({ dbInstance = null, transactions = [], dryRun = true } = {}) {
  const db = dbInstance || getDB();
  const state = computeFifoStateForTransactions(transactions);
  const missingCostBuys = [];

  for (const t of transactions) {
    if (!t) continue;
    const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
    if (invType === 'BUY' || invType === 'BUY_RECON' || invType === 'OPENING_LOT') {
      const qty = Math.abs(parseFloat(t.Quantity ?? t.quantity ?? 0) || 0);
      const cb = parseFloat(t.CostBasis ?? t.cost_basis ?? t.TradeValue ?? t.trade_value ?? t.INR ?? t.inr ?? 0) || 0;
      if (qty > QTY_EPSILON && cb <= 0) {
        missingCostBuys.push({
          transactionId: t.id || t._id || t.ID,
          date: t.Date || t.date || '',
          securitySymbol: t.SecuritySymbol || t.security_symbol || '',
          quantity: qty
        });
      }
    }
  }

  let persistedCount = 0;
  if (!dryRun) {
    const res = await recomputeAndPersistAllocations(db, transactions);
    persistedCount = res.allocationCount;
  }

  return {
    dryRun: Boolean(dryRun),
    totalPositions: state.positionSummaries.size,
    totalAllocations: state.allocations.length,
    persistedAllocations: persistedCount,
    anomalies: state.anomalies,
    missingCostBuys,
    hasAnomalies: state.anomalies.length > 0 || missingCostBuys.length > 0
  };
}
