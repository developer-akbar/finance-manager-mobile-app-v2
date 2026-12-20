/**
 * fifo_investment_accounting.test.js
 *
 * Comprehensive regression suite covering all 15 Stage-8 FIFO accounting & sync scenarios:
 * 1. Single BUY and full SELL
 * 2. Single BUY and partial SELL
 * 3. Multiple BUY prices and FIFO allocation
 * 4. Multiple partial SELLs
 * 5. Purchase brokerage included exactly once
 * 6. Separate expense transaction not double-counted
 * 7. Multiple investment accounts
 * 8. Same symbol with different ISIN
 * 9. Overselling prevention
 * 10. BUY/SELL editing and deletion
 * 11. Mutual fund unit redemption
 * 12. Corporate-action adjustments (SPLIT / UNIT_ADJUSTMENT)
 * 13. Duplicate sync package handling
 * 14. Reconciliation and snapshot restoration
 * 15. Historical migration and rollback
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import { initDB, closeDB, getDB, getRawIDB } from '../database/db.js';
import { setSetting } from '../database/settings.js';
import {
  addTransaction,
  updateTransaction,
  deleteTransaction,
  getTransactions
} from '../database/transactions.js';
import {
  computeFifoStateForTransactions,
  previewFifoSell,
  getAvailableHoldingsForAccount,
  recomputeAndPersistAllocations,
  getLotAllocations,
  runHistoricalFifoMigrationAudit
} from '../services/fifoAccounting.js';
import { calculateBrokerageState } from '../utils/brokerageAccounting.js';
import { calculateMutualFundPositions } from '../utils/mutualFundPositionEngine.js';
import { getUnifiedPortfolioData } from '../utils/portfolioSelector.js';
import { stagePeerPackageAtomically, buildDeterministicPackagePayload } from '../services/deltaTransport.js';
import { reconcileStagedEvents } from '../services/deltaReconciliation.js';
import { reconcileExistingDeviceWithSnapshot } from '../services/snapshotDeviceImport.js';
import { computeCanonicalSha256 } from '../utils/canonicalEntity.js';

const DEVICE_ID = 'dev_fifo_test_001';
const SNAP_ID = 'snap_1798000000000_c7e45442';

async function resetDb(deviceId = DEVICE_ID) {
  try { await closeDB(); } catch {}
  globalThis.indexedDB = new IDBFactory();
  const store = { finman_sync_device_id: deviceId };
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    clear: () => {
      for (const k of Object.keys(store)) delete store[k];
      store.finman_sync_device_id = deviceId;
    }
  };
  await initDB();
  const db = getDB();
  await db.run(
    'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, lifecycle_state) VALUES (?, ?, ?, ?, ?)',
    ['device_state', deviceId, SNAP_ID, 18, 'ACTIVE']
  );
  await setSetting('last_snapshot_id', SNAP_ID, { suppressDeltaQueue: true });
  await setSetting('last_cloud_version', '18', { suppressDeltaQueue: true });
  return db;
}

function makeInvTxn({
  id,
  date,
  type = 'BUY',
  account = 'Share Market',
  brokerage = 'Zerodha',
  symbol = 'INFY',
  isin = 'INE009A01021',
  qty = 10,
  unitPrice = 1000,
  tradeValue = null,
  totalCharges = 0,
  costBasis = null,
  realizedPnl = 0,
  settlementMode = 'BREAKDOWN',
  actualAmount = 0,
  folio = '',
  holdingMode = 'DEMAT'
}) {
  const tv = tradeValue !== null ? tradeValue : qty * unitPrice;
  const cb = costBasis !== null ? costBasis : (type === 'BUY' ? tv + totalCharges : 0);
  const netCash = type === 'BUY' ? -tv : (settlementMode === 'ACTUAL' && actualAmount > 0 ? actualAmount : tv - totalCharges);
  return {
    id,
    _id: id,
    ID: id,
    Date: date,
    Time: '10:00',
    Account: account,
    FromAccount: account,
    ToAccount: account,
    InvestmentAccount: account,
    investment_account: account,
    SubAccount: brokerage,
    Brokerage: brokerage,
    brokerage,
    Category: account,
    Note: symbol,
    INR: tv,
    Amount: String(tv),
    Currency: 'INR',
    'Income/Expense': 'Transfer-Out',
    Tags: `Ownership:PERSONAL${folio ? `|Folio:${folio}` : ''}|Mode:${holdingMode}`,
    InvestmentTransactionType: type,
    investment_transaction_type: type,
    SecuritySymbol: symbol,
    security_symbol: symbol,
    SecurityISIN: isin,
    security_isin: isin,
    Quantity: qty,
    quantity: qty,
    UnitPrice: unitPrice,
    unit_price: unitPrice,
    TradeValue: tv,
    trade_value: tv,
    CostBasis: cb,
    cost_basis: cb,
    TotalCharges: totalCharges,
    total_charges: totalCharges,
    SettlementMode: settlementMode,
    settlement_mode: settlementMode,
    ActualAmount: actualAmount,
    actual_amount: actualAmount,
    CashImpact: netCash,
    PositionQuantityChange: type === 'SELL' ? -qty : qty,
    RealizedPnl: realizedPnl,
    realized_pnl: realizedPnl
  };
}

test('FIFO Investment Lot Accounting & Automatic SELL Workflow Suite', async (t) => {
  await t.test('1 & 2. Single BUY with full SELL and partial SELL', async () => {
    const buy = makeInvTxn({ id: 'b1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 100 });
    const partialPreview = previewFifoSell({
      transactions: [buy],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 4,
      sellUnitPrice: 130,
      sellTradeValue: 520,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(partialPreview.valid, true);
    assert.equal(partialPreview.allocatedCostBasis, 400);
    assert.equal(partialPreview.estimatedRealizedPnl, 120);
    assert.equal(partialPreview.remainingQuantityAfterSale, 6);
    assert.equal(partialPreview.remainingCostBasisAfterSale, 600);

    const fullPreview = previewFifoSell({
      transactions: [buy],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 10,
      sellUnitPrice: 130,
      sellTradeValue: 1300,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(fullPreview.valid, true);
    assert.equal(fullPreview.allocatedCostBasis, 1000);
    assert.equal(fullPreview.estimatedRealizedPnl, 300);
    assert.equal(fullPreview.remainingQuantityAfterSale, 0);
    assert.equal(fullPreview.remainingCostBasisAfterSale, 0);
  });

  await t.test('3 & 4. Multiple BUY prices and multiple partial SELLs in strict FIFO order', async () => {
    const b1 = makeInvTxn({ id: 'b1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 100 });
    const b2 = makeInvTxn({ id: 'b2', date: '05/01/2026', type: 'BUY', qty: 10, unitPrice: 200 });
    // First partial sell: 15 units @ 250 = 3750. Consumes 10@100 (1000) + 5@200 (1000) = 2000 cost basis, PnL = 1750.
    const p1 = previewFifoSell({
      transactions: [b1, b2],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 15,
      sellUnitPrice: 250,
      sellTradeValue: 3750,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(p1.allocatedCostBasis, 2000);
    assert.equal(p1.estimatedRealizedPnl, 1750);
    assert.equal(p1.remainingQuantityAfterSale, 5);
    assert.equal(p1.remainingCostBasisAfterSale, 1000);
    assert.equal(p1.allocations.length, 2);
    assert.equal(p1.allocations[0].buyTransactionId, 'b1');
    assert.equal(p1.allocations[1].buyTransactionId, 'b2');

    const s1 = makeInvTxn({
      id: 's1', date: '10/01/2026', type: 'SELL', qty: 15, unitPrice: 250, tradeValue: 3750,
      costBasis: p1.allocatedCostBasis, realizedPnl: p1.estimatedRealizedPnl
    });
    // Second partial sell: 3 units @ 220 = 660. Consumes 3@200 (600), PnL = 60, remaining = 2 units / 400 cost.
    const p2 = previewFifoSell({
      transactions: [b1, b2, s1],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 3,
      sellUnitPrice: 220,
      sellTradeValue: 660,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(p2.allocatedCostBasis, 600);
    assert.equal(p2.estimatedRealizedPnl, 60);
    assert.equal(p2.remainingQuantityAfterSale, 2);
    assert.equal(p2.remainingCostBasisAfterSale, 400);

    // BrokerageAccounting integration check
    const s2 = makeInvTxn({
      id: 's2', date: '15/01/2026', type: 'SELL', qty: 3, unitPrice: 220, tradeValue: 660,
      costBasis: p2.allocatedCostBasis, realizedPnl: p2.estimatedRealizedPnl
    });
    const brState = calculateBrokerageState([b1, b2, s1, s2]);
    const holding = brState['Zerodha'].activeHoldings.find(h => h.symbol === 'INFY');
    assert.equal(holding.qty, 2);
    assert.equal(holding.investedCost, 400);
    assert.equal(holding.realizedPnL, 1810);
  });

  await t.test('5 & 6. Purchase brokerage included exactly once; separate expense transaction not double-counted', async () => {
    const buy = makeInvTxn({
      id: 'buy_chg_1', date: '01/02/2026', type: 'BUY', qty: 10, unitPrice: 100,
      tradeValue: 1000, totalCharges: 25, costBasis: 1025
    });
    // Companion CHARGE expense linked via split_group_id and tag
    const linkedChargeExpense = {
      id: 'chg_exp_1',
      Date: '01/02/2026',
      Account: 'HDFC Bank',
      Category: 'Investment Charges',
      Note: 'INFY Brokerage Charges',
      INR: 25,
      Amount: '25',
      'Income/Expense': 'Expense',
      InvestmentTransactionType: 'CHARGE',
      split_group_id: 'inv_charge_buy_chg_1',
      Tags: 'Zerodha|Ledger|CHARGE #inv_charge:buy_chg_1'
    };

    const preview = previewFifoSell({
      transactions: [buy, linkedChargeExpense],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 10,
      sellUnitPrice: 120,
      sellTradeValue: 1200,
      sellCharges: 15,
      settlementMode: 'BREAKDOWN'
    });

    assert.equal(preview.allocatedCostBasis, 1025, 'Purchase charge of 25 must be included once (not 1050, not 1000)');
    assert.equal(preview.netProceeds, 1185, 'Sell charge of 15 deducted from gross proceeds');
    assert.equal(preview.estimatedRealizedPnl, 160, '1185 - 1025 = 160');
  });

  await t.test('7 & 8. Multiple investment accounts & same symbol with different ISINs remain isolated', async () => {
    const bAcctA = makeInvTxn({
      id: 'b_a', date: '01/01/2026', account: 'Share Market', brokerage: 'Zerodha',
      symbol: 'ALPHA', isin: 'INE000A00001', qty: 10, unitPrice: 100
    });
    const bAcctB = makeInvTxn({
      id: 'b_b', date: '01/01/2026', account: 'Share Market', brokerage: 'Groww',
      symbol: 'ALPHA', isin: 'INE000A00001', qty: 5, unitPrice: 200
    });
    const bDiffIsin = makeInvTxn({
      id: 'b_c', date: '01/01/2026', account: 'Share Market', brokerage: 'Zerodha',
      symbol: 'ALPHA', isin: 'INE000A00002', qty: 8, unitPrice: 300
    });

    const zerodhaAvail = getAvailableHoldingsForAccount([bAcctA, bAcctB, bDiffIsin], 'Share Market', 'Zerodha');
    assert.equal(zerodhaAvail.length, 2, 'Two distinct ISINs in Zerodha must remain separate');

    const pSellA = previewFifoSell({
      transactions: [bAcctA, bAcctB, bDiffIsin],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'ALPHA',
      securityISIN: 'INE000A00001',
      sellQuantity: 10,
      sellUnitPrice: 150,
      sellTradeValue: 1500,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(pSellA.allocatedCostBasis, 1000);
    assert.equal(pSellA.remainingQuantityAfterSale, 0);
  });

  await t.test('9. Overselling prevention rejects quantity > available holdings', async () => {
    const buy = makeInvTxn({ id: 'b1', date: '01/01/2026', type: 'BUY', qty: 5, unitPrice: 100 });
    const oversell = previewFifoSell({
      transactions: [buy],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 6,
      sellUnitPrice: 120,
      sellTradeValue: 720
    });
    assert.equal(oversell.valid, false);
    assert.equal(oversell.error, 'INSUFFICIENT_HOLDINGS');
  });

  await t.test('10. BUY/SELL editing and deletion recomputes persisted lot allocations cleanly', async () => {
    const db = await resetDb();
    await addTransaction(makeInvTxn({ id: 'b_edit_1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 100 }));
    await addTransaction(makeInvTxn({ id: 'b_edit_2', date: '02/01/2026', type: 'BUY', qty: 10, unitPrice: 200 }));
    await addTransaction(makeInvTxn({ id: 's_edit_1', date: '05/01/2026', type: 'SELL', qty: 12, unitPrice: 250, tradeValue: 3000 }));

    let allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 2);
    assert.equal(allocs.reduce((s, a) => s + a.allocated_cost_basis, 0), 1400);

    // Edit SELL qty from 12 -> 8 (should now consume only from b_edit_1)
    await updateTransaction('s_edit_1', makeInvTxn({ id: 's_edit_1', date: '05/01/2026', type: 'SELL', qty: 8, unitPrice: 250, tradeValue: 2000 }));
    allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 1);
    assert.equal(allocs[0].buy_transaction_id, 'b_edit_1');
    assert.equal(allocs[0].allocated_cost_basis, 800);

    // Delete SELL -> allocations must drop to 0
    await deleteTransaction('s_edit_1');
    allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 0);
  });

  await t.test('11. Mutual fund unit redemption uses FIFO lot consumption accurately', async () => {
    const mfB1 = makeInvTxn({
      id: 'mf_b1', date: '01/01/2026', account: 'Mutual Funds', brokerage: 'ETMoney',
      symbol: 'Quant ELSS', isin: 'INF966L01986', qty: 100, unitPrice: 50, folio: '12345', holdingMode: 'NON_DEMAT'
    });
    const mfB2 = makeInvTxn({
      id: 'mf_b2', date: '01/02/2026', account: 'Mutual Funds', brokerage: 'ETMoney',
      symbol: 'Quant ELSS', isin: 'INF966L01986', qty: 100, unitPrice: 60, folio: '12345', holdingMode: 'NON_DEMAT'
    });
    const mfSell = makeInvTxn({
      id: 'mf_s1', date: '01/03/2026', account: 'Mutual Funds', brokerage: 'ETMoney', type: 'SELL',
      symbol: 'Quant ELSS', isin: 'INF966L01986', qty: 150, unitPrice: 70, tradeValue: 10500,
      costBasis: 8000, realizedPnl: 2500, folio: '12345', holdingMode: 'NON_DEMAT'
    });

    const mfRes = calculateMutualFundPositions([mfB1, mfB2, mfSell]);
    assert.equal(mfRes.positions.length, 1);
    assert.equal(mfRes.positions[0].currentUnits, 50);
    assert.equal(mfRes.positions[0].remainingCostBasis, 3000);
    assert.equal(mfRes.positions[0].realizedPnl, 2500);
  });

  await t.test('12. Corporate-action adjustments (SPLIT / UNIT_ADJUSTMENT) scale remaining units while preserving cost basis', async () => {
    const buy = makeInvTxn({ id: 'corp_b1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 1000, tradeValue: 10000, costBasis: 10000 });
    // 1:1 bonus / 2:1 split -> +10 units (total 20 units, total cost still 10000 -> unit cost 500)
    const split = {
      id: 'corp_adj_1',
      Date: '15/01/2026',
      Time: '09:00',
      InvestmentAccount: 'Share Market',
      Brokerage: 'Zerodha',
      InvestmentTransactionType: 'SPLIT',
      SecuritySymbol: 'INFY',
      SecurityISIN: 'INE009A01021',
      Quantity: 10,
      PositionQuantityChange: 10,
      Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };
    const sellAfterSplit = previewFifoSell({
      transactions: [buy, split],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 5,
      sellUnitPrice: 600,
      sellTradeValue: 3000,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(sellAfterSplit.valid, true);
    assert.equal(sellAfterSplit.availableQuantityBeforeSale, 20);
    assert.equal(sellAfterSplit.allocatedCostBasis, 2500);
    assert.equal(sellAfterSplit.estimatedRealizedPnl, 500);
    assert.equal(sellAfterSplit.remainingQuantityAfterSale, 15);
    assert.equal(sellAfterSplit.remainingCostBasisAfterSale, 7500);
  });

  await t.test('13 & 14. Duplicate sync packages, delta reconciliation, and snapshot restoration preserve lot allocations without duplication', async () => {
    const db = await resetDb();
    const PEER_ID = 'dev_peer_sync_fifo';
    await db.run(
      'INSERT OR REPLACE INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, ?, ?, ?)',
      [PEER_ID, 0, 0, SNAP_ID]
    );

    const b1 = makeInvTxn({ id: 'sync_b1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 100 });
    const s1 = makeInvTxn({ id: 'sync_s1', date: '02/01/2026', type: 'SELL', qty: 4, unitPrice: 150, tradeValue: 600, costBasis: 400, realizedPnl: 200 });
    const pkgPayload = buildDeterministicPackagePayload({
      deviceId: PEER_ID,
      startSequence: 1,
      endSequence: 2,
      baseSnapshotId: SNAP_ID,
      baseCloudVersion: 18,
      events: [
        {
          event_id: 'ev_sync_b1',
          device_id: PEER_ID,
          sequence: 1,
          timestamp: '2026-01-01T10:00:00.000Z',
          collection: 'investment_transactions',
          entity_id: 'sync_b1',
          operation: 'INSERT',
          base_checksum: null,
          new_checksum: await computeCanonicalSha256(b1),
          payload: b1
        },
        {
          event_id: 'ev_sync_s1',
          device_id: PEER_ID,
          sequence: 2,
          timestamp: '2026-01-02T10:00:00.000Z',
          collection: 'investment_transactions',
          entity_id: 'sync_s1',
          operation: 'INSERT',
          base_checksum: null,
          new_checksum: await computeCanonicalSha256(s1),
          payload: s1
        }
      ]
    });

    // Stage once, then stage duplicate package
    await stagePeerPackageAtomically({ packagePayload: pkgPayload, packageChecksum: 'chk_pkg_1' });
    await stagePeerPackageAtomically({ packagePayload: pkgPayload, packageChecksum: 'chk_pkg_1' });

    const reconRes = await reconcileStagedEvents();
    assert.equal(reconRes.reconciledCount, 2);
    let allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 1);
    assert.equal(allocs[0].allocated_quantity, 4);
    assert.equal(allocs[0].allocated_cost_basis, 400);

    // Snapshot restoration into v19 preserves/recomputes allocations cleanly
    const SNAP_V19 = 'snap_1799000000000_c7e45442';
    const snapRes = await reconcileExistingDeviceWithSnapshot({
      confirmation: 'CONFIRM_RECONCILE_EXISTING_DEVICE',
      replayInboundDeltas: false,
      snapshotPayload: {
        snapshot_id: SNAP_V19,
        parent_snapshot_id: SNAP_ID,
        cloud_version: 19,
        schema_version: 13,
        created_at: new Date().toISOString(),
        device_id: 'dev_c7e4544221f4',
        covered_peer_watermarks: { [PEER_ID]: 2 },
        entities: {
          transactions: [],
          investment_transactions: [b1, s1],
          accounts: [],
          categories: []
        }
      }
    });
    assert.equal(snapRes.success, true);
    allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 1);
    assert.equal(allocs[0].allocated_cost_basis, 400);
  });

  await t.test('15. Historical migration dry-run, anomaly detection, and persisted reconstruction', async () => {
    const db = await resetDb();
    const b1 = makeInvTxn({ id: 'hist_b1', date: '01/01/2025', type: 'BUY', qty: 10, unitPrice: 100 });
    const s1 = makeInvTxn({ id: 'hist_s1', date: '01/06/2025', type: 'SELL', qty: 5, unitPrice: 150, tradeValue: 750, costBasis: 0, realizedPnl: 0 });
    const sOversell = makeInvTxn({ id: 'hist_s2', date: '01/07/2025', type: 'SELL', qty: 8, unitPrice: 150, tradeValue: 1200, costBasis: 0, realizedPnl: 0 });

    // Dry run detects anomaly (3 unallocated units on hist_s2) without mutating DB
    const dryReport = await runHistoricalFifoMigrationAudit({
      dbInstance: db,
      transactions: [b1, s1, sOversell],
      dryRun: true
    });
    assert.equal(dryReport.hasAnomalies, true);
    assert.equal(dryReport.anomalies.length, 1);
    assert.equal(dryReport.anomalies[0].unallocatedQuantity, 3);
    assert.equal((await getLotAllocations(db)).length, 0);

    // Clean historical set persists allocations without altering original transaction records
    await addTransaction(b1);
    await addTransaction(s1);
    const migReport = await runHistoricalFifoMigrationAudit({
      dbInstance: db,
      transactions: await getTransactions(),
      dryRun: false
    });
    assert.equal(migReport.hasAnomalies, false);
    assert.equal(migReport.persistedAllocations, 1);

    const txnsAfter = await getTransactions();
    const origSell = txnsAfter.find(t => t.id === 'hist_s1');
    assert.equal(origSell.id, 'hist_s1', 'Original transaction ID preserved');
    assert.equal(origSell.CostBasis, 0, 'Historical transaction value not silently mutated');
  });

  await t.test('16. Same-day purchases deterministic FIFO ordering, fractional MF precision, and calculation determinism', async () => {
    const bMorning = { ...makeInvTxn({ id: 'sd_a', date: '10/03/2026', account: 'Mutual Funds', brokerage: 'ETMoney', symbol: 'Quant MF', isin: 'INF966L01986', qty: 16.267, unitPrice: 100, tradeValue: 1626.7, costBasis: 1626.7 }), Time: '09:15' };
    const bAfternoon = { ...makeInvTxn({ id: 'sd_b', date: '10/03/2026', account: 'Mutual Funds', brokerage: 'ETMoney', symbol: 'Quant MF', isin: 'INF966L01986', qty: 12.345, unitPrice: 200, tradeValue: 2469, costBasis: 2469 }), Time: '14:30' };

    const sellPreview1 = previewFifoSell({
      transactions: [bAfternoon, bMorning], // deliberately out of order input
      investmentAccount: 'Mutual Funds',
      subAccount: 'ETMoney',
      securitySymbol: 'Quant MF',
      securityISIN: 'INF966L01986',
      sellQuantity: 20.112,
      sellUnitPrice: 220,
      sellTradeValue: 4424.64,
      settlementMode: 'BREAKDOWN'
    });
    const sellPreview2 = previewFifoSell({
      transactions: [bMorning, bAfternoon],
      investmentAccount: 'Mutual Funds',
      subAccount: 'ETMoney',
      securitySymbol: 'Quant MF',
      securityISIN: 'INF966L01986',
      sellQuantity: 20.112,
      sellUnitPrice: 220,
      sellTradeValue: 4424.64,
      settlementMode: 'BREAKDOWN'
    });

    assert.deepEqual(sellPreview1, sellPreview2, 'Repeated calculations must be strictly deterministic regardless of input order');
    assert.equal(sellPreview1.allocations.length, 2);
    assert.equal(sellPreview1.allocations[0].buyTransactionId, 'sd_a', 'Morning lot consumed first');
    assert.equal(sellPreview1.allocations[0].allocatedQuantity, 16.267);
    assert.equal(sellPreview1.allocations[1].buyTransactionId, 'sd_b');
    assert.equal(sellPreview1.allocations[1].allocatedQuantity, 3.845);
    assert.equal(sellPreview1.remainingQuantityAfterSale, 8.5);
    // 1626.7 + (3.845 * 200 = 769) = 2395.7
    assert.equal(sellPreview1.allocatedCostBasis, 2395.7);
    assert.equal(sellPreview1.remainingCostBasisAfterSale, 1700);
  });

  await t.test('17. Zero-quantity, invalid-price, and concurrent/repeated SELL oversell prevention', async () => {
    const bValid = makeInvTxn({ id: 'zv_b1', date: '01/04/2026', qty: 10, unitPrice: 100 });
    const bZero = makeInvTxn({ id: 'zv_b0', date: '02/04/2026', qty: 0, unitPrice: 100 });
    const bNaN = makeInvTxn({ id: 'zv_bnan', date: '02/04/2026', qty: Number.NaN, unitPrice: Number.NaN });

    const st = computeFifoStateForTransactions([bValid, bZero, bNaN]);
    const pos = Array.from(st.positionSummaries.values())[0];
    assert.equal(pos.availableQuantity, 10, 'Zero/NaN quantity rows must not corrupt available quantity');

    // First SELL consumes 7 units; second concurrent/repeated SELL for 5 units must be blocked
    const sFirst = makeInvTxn({ id: 'zv_s1', date: '05/04/2026', type: 'SELL', qty: 7, unitPrice: 120, tradeValue: 840, costBasis: 700, realizedPnl: 140 });
    const secondAttempt = previewFifoSell({
      transactions: [bValid, bZero, bNaN, sFirst],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 5,
      sellUnitPrice: 120,
      sellTradeValue: 600
    });
    assert.equal(secondAttempt.valid, false);
    assert.equal(secondAttempt.error, 'INSUFFICIENT_HOLDINGS');
    assert.equal(secondAttempt.availableQuantityBeforeSale, 3);
  });

  await t.test('18. Linked charge expense remains in ledger; editing or deleting linked charge recalculates allocations safely', async () => {
    const db = await resetDb();
    // BUY with raw costBasis == tradeValue (1000) and totalCharges == 0, plus linked CHARGE expense of 25
    const buy = makeInvTxn({
      id: 'chg_buy_1', date: '01/05/2026', type: 'BUY', qty: 10, unitPrice: 100,
      tradeValue: 1000, totalCharges: 0, costBasis: 1000
    });
    const linkedCharge = {
      id: 'chg_row_1',
      Date: '01/05/2026',
      Time: '10:00',
      Account: 'HDFC Bank',
      Category: 'Investment Charges',
      Note: 'INFY Brokerage Charges',
      INR: 25,
      Amount: '25',
      'Income/Expense': 'Expense',
      InvestmentTransactionType: 'CHARGE',
      split_group_id: 'inv_charge_chg_buy_1',
      Tags: 'Zerodha|Ledger|CHARGE #inv_charge:chg_buy_1'
    };
    const sell = makeInvTxn({
      id: 'chg_sell_1', date: '10/05/2026', type: 'SELL', qty: 10, unitPrice: 130,
      tradeValue: 1300, totalCharges: 10, costBasis: 1025, realizedPnl: 265
    });

    await addTransaction(buy);
    await addTransaction(linkedCharge);
    await addTransaction(sell);

    // Expense ledger keeps the CHARGE row
    const allTxns = await getTransactions();
    const expRow = allTxns.find(t => t.id === 'chg_row_1');
    assert.ok(expRow, 'Linked expense transaction must remain in expense ledger');
    assert.equal(expRow.INR, 25);

    let allocs = await getLotAllocations(db);
    assert.equal(allocs.length, 1);
    assert.equal(allocs[0].allocated_cost_basis, 1025, 'Initial allocation includes linked charge 25 once');

    // Edit linked charge 25 -> 40
    await updateTransaction('chg_row_1', { ...linkedCharge, INR: 40, Amount: '40' });
    allocs = await getLotAllocations(db);
    assert.equal(allocs[0].allocated_cost_basis, 1040, 'Editing linked charge recalculates allocated cost basis to 1040');

    // Delete linked charge -> recalculates cleanly back to 1000
    await deleteTransaction('chg_row_1');
    allocs = await getLotAllocations(db);
    assert.equal(allocs[0].allocated_cost_basis, 1000, 'Deleting linked charge safely recalculates cost basis to 1000');
  });

  await t.test('19. Schema v18 store, reopen persistence, and interrupted recomputation recovery', async () => {
    const db = await resetDb();
    const rawIdb = getRawIDB();
    assert.equal(rawIdb.version, 18, 'IndexedDB schema version must be 18');
    assert.ok(rawIdb.objectStoreNames.contains('investment_lot_allocations'), 'investment_lot_allocations object store must exist');

    await addTransaction(makeInvTxn({ id: 'reopen_b1', date: '01/06/2026', type: 'BUY', qty: 10, unitPrice: 100 }));
    await addTransaction(makeInvTxn({ id: 'reopen_s1', date: '05/06/2026', type: 'SELL', qty: 4, unitPrice: 125, tradeValue: 500 }));
    assert.equal((await getLotAllocations(db)).length, 1);

    // Simulate interrupted/cleared allocation table, then app reopen & recompute
    await db.run('DELETE FROM investment_lot_allocations');
    assert.equal((await getLotAllocations(db)).length, 0);

    await closeDB();
    await initDB();
    const reopenedDb = getDB();
    const migRes = await runHistoricalFifoMigrationAudit({
      dbInstance: reopenedDb,
      transactions: await getTransactions(),
      dryRun: false
    });
    assert.equal(migRes.persistedAllocations, 1);
    assert.equal((await getLotAllocations(reopenedDb))[0].allocated_cost_basis, 400);
  });

  await t.test('20. Portfolio regression: getUnifiedPortfolioData reflects FIFO holdings, remaining cost, avg cost, and realized P&L', async () => {
    const b1 = makeInvTxn({ id: 'pf_b1', date: '01/01/2026', type: 'BUY', qty: 10, unitPrice: 100, totalCharges: 10, costBasis: 1010 });
    const b2 = makeInvTxn({ id: 'pf_b2', date: '02/01/2026', type: 'BUY', qty: 10, unitPrice: 200, totalCharges: 20, costBasis: 2020 });
    const s1 = makeInvTxn({ id: 'pf_s1', date: '10/01/2026', type: 'SELL', qty: 12, unitPrice: 250, tradeValue: 3000, totalCharges: 15, costBasis: 1414, realizedPnl: 1571 });

    const portfolio = getUnifiedPortfolioData([b1, b2, s1]);
    const pos = portfolio.shareMarketPositions.find(p => p.security === 'INFY' && p.status === 'ACTIVE');
    assert.ok(pos, 'Active INFY position must be present in unified portfolio');
    assert.equal(pos.currentUnits, 8);
    assert.equal(pos.remainingCostBasis, 1616, '8 remaining units from lot 2 @ 202/unit = 1616');
    assert.equal(pos.averageCostPerUnit, 202);
    assert.equal(pos.realizedPnl, 1571);
  });
});
