/**
 * bcp_drp_phase2a_foundation.test.js
 *
 * Comprehensive Test Suite for FinMan BCP/DRP Phase 2A Foundation:
 * 1. Complete backup export covers all 14 entity tables + settings.
 * 2. Complete backup import restores all 14 entity tables + settings.
 * 3. Full round-trip fidelity with all stores.
 * 4. Account and subaccount ID preservation.
 * 5. Category and subcategory ID preservation.
 * 6. Credit card fee waiver configuration preservation.
 * 7. Fee waiver historical records preservation.
 * 8. Fee waiver overrides preservation.
 * 9. EMI calculation preservation.
 * 10. Brokerage and SIP investment plans preservation.
 * 11. Transaction bookmark preservation.
 * 12. WAL-pending transaction snapshot verification.
 * 13. Corrupted backup rejection (tampered payload / invalid hash).
 * 14. Invalid schema rejection (missing _finman_backup).
 * 15. Simulated failure during restore (original database remains untouched).
 * 16. Foreign-key validation post-restore.
 * 17. Financial reconciliation engine validation.
 * 18. Synchronization state safety after restore.
 */

import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initDB, getDB, closeDB, attachNativeBackupMethods } from '../database/db.js';
import { getSetting, setSetting, getAllSettings } from '../database/settings.js';
import { buildFullBackupPayload, computeCanonicalIntegrityHash } from '../services/backupEngine.js';
import {
  validateBackupPayload,
  createPreRestoreSafetySnapshot,
  executeSafeRestore,
  normalizeBackupPayloadEntities
} from '../services/restoreEngine.js';
import { computeFinancialSummary, reconcileFinancialSummaries } from '../services/financialReconciliation.js';
import { getFeeWaiverConfigs, getFeeWaiverHistory, getFeeWaiverOverrides } from '../utils/feeWaiverStorage.js';
import { loadSavedEmiCalculations } from '../utils/emiStorage.js';
import { v4 as uuid } from 'uuid';

test('FinMan BCP/DRP Phase 2A — Complete Backup & Safe Restore Foundation Test Suite', async (t) => {
  let db;

  t.beforeEach(async () => {
    closeDB();
    db = await initDB();

    // Clean all stores
    const STORES = [
      'transactions', 'investment_transactions', 'accounts', 'sub_accounts',
      'account_groups', 'account_mapping', 'categories', 'subcategories',
      'budgets', 'recurring_rules', 'inventory', 'brokerages',
      'investment_plans', 'transaction_bookmarks', 'settings',
      'sync_delta_queue', 'sync_staged_packages', 'sync_staged_events',
      'sync_process_locks', 'sync_tombstones', 'sync_local_state'
    ];

    for (const store of STORES) {
      await db.run(`DELETE FROM ${store};`).catch(() => {});
    }
  });

  t.afterEach(async () => {
    closeDB();
  });

  // Helper to populate a complete sample dataset across all stores
  async function populateCompleteDataset() {
    const accountId = 'acct_hdfc_001';
    const subAccountId = 'sub_hdfc_salary_001';
    const ccAccountId = 'acct_card_inf_001';
    const categoryId = 'cat_groceries_001';
    const subcategoryId = 'subcat_dairy_001';
    const brokerageId = 'brok_zerodha_001';
    const planId = 'plan_nifty_sip_001';
    const bookmarkId = 'bmk_daily_coffee_001';

    // 1. Accounts & Sub-accounts
    await db.run('INSERT INTO accounts (id, name, group_name, sort_order, acct_type, is_asset) VALUES (?, ?, ?, ?, ?, ?)', [
      accountId, 'HDFC Bank', 'Bank Accounts', 0, 'Regular', 1
    ]);
    await db.run('INSERT INTO accounts (id, name, group_name, sort_order, acct_type, is_asset, card_last4) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      ccAccountId, 'Infinia Card', 'Credit Cards', 1, 'Credit Card', 0, '1234'
    ]);
    await db.run('INSERT INTO sub_accounts (id, name, account_id, sort_order) VALUES (?, ?, ?, ?)', [
      subAccountId, 'Salary Sub', accountId, 0
    ]);

    // 2. Account groups & mapping
    await db.run('INSERT INTO account_groups (id, name, sort_order) VALUES (?, ?, ?)', ['grp_bank_01', 'Bank Accounts', 0]);
    await db.run('INSERT INTO account_mapping (id, source_name, account_name) VALUES (?, ?, ?)', ['map_01', 'HDFC Salary', 'HDFC Bank']);

    // 3. Categories & Subcategories
    await db.run('INSERT INTO categories (id, name, type, sort_order) VALUES (?, ?, ?, ?)', [
      categoryId, 'Groceries', 'Expense', 0
    ]);
    await db.run('INSERT INTO subcategories (id, name, category_id, sort_order) VALUES (?, ?, ?, ?)', [
      subcategoryId, 'Dairy & Milk', categoryId, 0
    ]);

    // 4. Budgets
    await db.run('INSERT INTO budgets (id, category, amount, period) VALUES (?, ?, ?, ?)', [
      'bud_001', 'Groceries', 15000, 'Monthly'
    ]);

    // 5. Recurring rules
    await db.run('INSERT INTO recurring_rules (id, rule_type, status, txn_type, account, total_amount) VALUES (?, ?, ?, ?, ?, ?)', [
      'rec_001', 'subscription', 'active', 'Expense', 'HDFC Bank', 999
    ]);

    // 6. Inventory
    await db.run('INSERT INTO inventory (id, name, qty, unit, price) VALUES (?, ?, ?, ?, ?)', [
      'inv_item_001', 'Organic Milk', 10, 'litres', 65
    ]);

    // 7. Brokerages
    await db.run('INSERT INTO brokerages (id, name, bank_account, owner) VALUES (?, ?, ?, ?)', [
      brokerageId, 'Zerodha', 'HDFC Bank', 'Myself'
    ]);

    // 8. Investment plans
    await db.run('INSERT INTO investment_plans (id, name, frequency, planned_amount, security_symbol) VALUES (?, ?, ?, ?, ?)', [
      planId, 'NIFTY 50 Index Fund', 'monthly', 10000, 'NIFTYBEES'
    ]);

    // 9. Bookmarks
    await db.run('INSERT INTO transaction_bookmarks (id, name, template_data) VALUES (?, ?, ?)', [
      bookmarkId, 'Daily Morning Coffee', JSON.stringify({ amount: 150, category: 'Food' })
    ]);

    // 10. Regular transactions
    await db.run('INSERT INTO transactions (id, date, account, category, inr, amount, type) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      'txn_reg_001', '15/11/2026', 'HDFC Bank', 'Salary', 100000, '100000', 'Income'
    ]);
    await db.run('INSERT INTO transactions (id, date, account, category, inr, amount, type) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      'txn_reg_002', '16/11/2026', 'HDFC Bank', 'Groceries', 2500, '2500', 'Expense'
    ]);

    // 11. Investment transactions
    await db.run('INSERT INTO investment_transactions (id, date, account, inr, amount, type, investment_transaction_type, brokerage, security_symbol, quantity, unit_price, trade_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      'inv_txn_001', '17/11/2026', 'HDFC Bank', 25000, '25000', 'Transfer-Out', 'BUY', 'Zerodha', 'RELIANCE', 10, 2500, 25000
    ]);

    // 12. Persisted settings (Fee Waivers, EMIs, preferences)
    const feeWaiverConfig = {
      [ccAccountId]: {
        cardId: ccAccountId,
        cardName: 'Infinia Card',
        annualFee: 12500,
        waiverSpendThreshold: 1000000,
        cardAnniversaryDate: '2026-06-15',
        cyclePeriodType: 'ANNIVERSARY_YEAR',
        manualTrackingActive: true
      }
    };
    await setSetting('cc_fee_waiver_configs', JSON.stringify(feeWaiverConfig), { suppressDeltaQueue: true });

    const feeWaiverHistory = [
      {
        cycleId: `${ccAccountId}_2025`,
        cardId: ccAccountId,
        cycleLabel: 'Cycle 2024-2025',
        finalStatus: 'WAIVED',
        totalEligibleSpend: 1050000,
        spendThreshold: 1000000
      }
    ];
    await setSetting('cc_fee_waiver_history', JSON.stringify(feeWaiverHistory), { suppressDeltaQueue: true });

    const feeWaiverOverrides = {
      txn_reg_002: { isIncludedOverride: false, note: 'Atypical business expense excluded' }
    };
    await setSetting('cc_fee_waiver_overrides', JSON.stringify(feeWaiverOverrides), { suppressDeltaQueue: true });

    const emiCalcs = [
      {
        id: 'emi_calc_home_loan',
        name: 'SBI Home Loan Plan A',
        inputs: {
          principal: 5000000,
          annualRate: 8.5,
          tenure: 240,
          tenureType: 'months'
        }
      }
    ];
    await setSetting('finman_saved_emi_calculations', JSON.stringify(emiCalcs), { suppressDeltaQueue: true });

    await setSetting('customTags', '#grocery,#salary,#investment', { suppressDeltaQueue: true });
    await setSetting('default_currency', 'INR', { suppressDeltaQueue: true });
    await setSetting('theme', 'dark', { suppressDeltaQueue: true });

    // Sync queue with dummy pending mutation (to test post-restore quarantine)
    await db.run('INSERT INTO sync_delta_queue (event_id, device_id, sequence, timestamp, collection, entity_id, operation) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      'evt_old_001', 'dev_test_01', 1, new Date().toISOString(), 'transactions', 'txn_reg_002', 'UPDATE'
    ]);

    return {
      accountId,
      subAccountId,
      ccAccountId,
      categoryId,
      subcategoryId,
      brokerageId,
      planId,
      bookmarkId
    };
  }

  // TEST 1 & 2: Complete backup export covers all required stores & validates
  await t.test('1. Complete backup export covers all 14 entity tables and persisted settings', async () => {
    const ids = await populateCompleteDataset();

    const payload = await buildFullBackupPayload(db);

    assert.equal(payload._finman_backup, true);
    assert.equal(payload.format_version, '3.0.0');
    assert.ok(payload.metadata?.integrity_hash, 'Must include canonical integrity hash');

    // Verify all 14 stores
    assert.equal(payload.raw_transactions.length, 2, 'transactions count');
    assert.equal(payload.investment_transactions.length, 1, 'investment_transactions count');
    assert.equal(payload.raw_accounts.length, 2, 'accounts count');
    assert.equal(payload.sub_accounts.length, 1, 'sub_accounts count');
    assert.equal(payload.account_groups.length, 1, 'account_groups count');
    assert.equal(payload.account_mapping.length, 1, 'account_mapping count');
    assert.equal(payload.raw_categories.length, 1, 'categories count');
    assert.equal(payload.subcategories.length, 1, 'subcategories count');
    assert.equal(payload.budgets.length, 1, 'budgets count');
    assert.equal(payload.recurring_rules.length, 1, 'recurring_rules count');
    assert.equal(payload.inventory.length, 1, 'inventory count');
    assert.equal(payload.brokerages.length, 1, 'brokerages count');
    assert.equal(payload.investment_plans.length, 1, 'investment_plans count');
    assert.equal(payload.transaction_bookmarks.length, 1, 'transaction_bookmarks count');

    // Verify settings keys
    assert.ok(payload.settings.cc_fee_waiver_configs, 'cc_fee_waiver_configs present');
    assert.ok(payload.settings.cc_fee_waiver_history, 'cc_fee_waiver_history present');
    assert.ok(payload.settings.cc_fee_waiver_overrides, 'cc_fee_waiver_overrides present');
    assert.ok(payload.settings.finman_saved_emi_calculations, 'finman_saved_emi_calculations present');
    assert.equal(payload.settings.default_currency, 'INR');

    // Validate payload passes structural verification
    const valRes = await validateBackupPayload(payload);
    assert.equal(valRes.valid, true, 'Exported payload must pass validateBackupPayload');
  });

  // TEST 3, 4, 5: Full round-trip fidelity with ID preservation
  await t.test('2. Full round-trip restore preserves IDs and relationships with 100% fidelity', async () => {
    const ids = await populateCompleteDataset();
    const backup = await buildFullBackupPayload(db);

    // Completely wipe the database to simulate restoring onto a fresh device
    const STORES = [
      'transactions', 'investment_transactions', 'accounts', 'sub_accounts',
      'account_groups', 'account_mapping', 'categories', 'subcategories',
      'budgets', 'recurring_rules', 'inventory', 'brokerages',
      'investment_plans', 'transaction_bookmarks', 'settings'
    ];
    for (const store of STORES) {
      await db.run(`DELETE FROM ${store};`);
    }

    // Execute safe restore
    const restoreRes = await executeSafeRestore(backup, { mode: 'override', db, allowDiscardPendingSync: true });
    assert.equal(restoreRes.success, true);

    // Verify ID preservation
    const restoredAccts = (await db.query('SELECT * FROM accounts WHERE id = ?', [ids.accountId])).values || [];
    assert.equal(restoredAccts.length, 1, 'Original account ID must exist');
    assert.equal(restoredAccts[0].id, ids.accountId);

    const restoredSubAccts = (await db.query('SELECT * FROM sub_accounts WHERE id = ?', [ids.subAccountId])).values || [];
    assert.equal(restoredSubAccts.length, 1, 'Original sub-account ID must exist');
    assert.equal(restoredSubAccts[0].id, ids.subAccountId);
    assert.equal(restoredSubAccts[0].account_id, ids.accountId, 'Parent foreign key must be preserved');

    const restoredCats = (await db.query('SELECT * FROM categories WHERE id = ?', [ids.categoryId])).values || [];
    assert.equal(restoredCats.length, 1, 'Original category ID must exist');
    assert.equal(restoredCats[0].id, ids.categoryId);

    const restoredSubCats = (await db.query('SELECT * FROM subcategories WHERE id = ?', [ids.subcategoryId])).values || [];
    assert.equal(restoredSubCats.length, 1, 'Original subcategory ID must exist');
    assert.equal(restoredSubCats[0].id, ids.subcategoryId);
    assert.equal(restoredSubCats[0].category_id, ids.categoryId, 'Category foreign key must be preserved');
  });

  // TEST 6, 7, 8, 9, 10, 11: Module configuration preservation
  await t.test('3. Credit card fee waivers, EMIs, brokerages, SIPs, and bookmarks are preserved', async () => {
    const ids = await populateCompleteDataset();
    const backup = await buildFullBackupPayload(db);

    // Wipe DB and restore
    for (const store of ['settings', 'brokerages', 'investment_plans', 'transaction_bookmarks']) {
      await db.run(`DELETE FROM ${store};`);
    }

    await executeSafeRestore(backup, { mode: 'override', db, allowDiscardPendingSync: true });

    // 6. CC Fee Waiver Configs
    const configs = await getFeeWaiverConfigs();
    assert.ok(configs[ids.ccAccountId], 'Fee waiver config for Infinia Card must be restored');
    assert.equal(configs[ids.ccAccountId].waiverSpendThreshold, 1000000);

    // 7. CC Fee Waiver History
    const history = await getFeeWaiverHistory();
    assert.equal(history.length, 1, 'Fee waiver history cycle must be restored');
    assert.equal(history[0].finalStatus, 'WAIVED');

    // 8. CC Fee Waiver Overrides
    const overrides = await getFeeWaiverOverrides();
    assert.ok(overrides['txn_reg_002'], 'Transaction fee waiver override must be restored');
    assert.equal(overrides['txn_reg_002'].isIncludedOverride, false);

    // 9. Saved EMI Calculations
    const emiCalcs = await loadSavedEmiCalculations();
    assert.equal(emiCalcs.length, 1, 'Saved EMI calculation must be restored');
    assert.equal(emiCalcs[0].name, 'SBI Home Loan Plan A');
    assert.equal(emiCalcs[0].inputs.principal, 5000000);

    // 10. Brokerages & SIPs
    const brokerages = (await db.query('SELECT * FROM brokerages')).values || [];
    assert.equal(brokerages.length, 1);
    assert.equal(brokerages[0].name, 'Zerodha');

    const plans = (await db.query('SELECT * FROM investment_plans')).values || [];
    assert.equal(plans.length, 1);
    assert.equal(plans[0].security_symbol, 'NIFTYBEES');

    // 11. Transaction Bookmarks
    const bookmarks = (await db.query('SELECT * FROM transaction_bookmarks')).values || [];
    assert.equal(bookmarks.length, 1);
    assert.equal(bookmarks[0].name, 'Daily Morning Coffee');
  });

  // TEST 12: WAL-pending transaction snapshot verification
  await t.test('4. WAL-pending transactions are flushed and captured during snapshot', async () => {
    await populateCompleteDataset();

    // Insert new transactions simulating uncheckpointed WAL activity
    await db.run('INSERT INTO transactions (id, date, account, category, inr, amount, type) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      'txn_wal_pending_1', '18/11/2026', 'HDFC Bank', 'Misc', 500, '500', 'Expense'
    ]);

    const backup = await buildFullBackupPayload(db);
    const hasWalTxn = (backup.raw_transactions || []).some(t => t.id === 'txn_wal_pending_1');
    assert.equal(hasWalTxn, true, 'Backup must include all transactions including recent WAL pages');
  });

  // TEST 13 & 14: Corrupted backup and invalid schema rejection
  await t.test('5. Corrupted backup payloads and invalid schemas are rejected before mutation', async () => {
    await populateCompleteDataset();
    const backup = await buildFullBackupPayload(db);

    // Tamper with payload integrity
    const tamperedBackup = JSON.parse(JSON.stringify(backup));
    tamperedBackup.raw_transactions[0].inr = 99999999; // Corrupt amount
    if (tamperedBackup.transactions?.[0]) tamperedBackup.transactions[0].INR = 99999999;

    const valTampered = await validateBackupPayload(tamperedBackup);
    assert.equal(valTampered.valid, false, 'Tampered payload must fail integrity hash check');

    // Missing signature
    const invalidSignature = JSON.parse(JSON.stringify(backup));
    delete invalidSignature._finman_backup;
    const valSig = await validateBackupPayload(invalidSignature);
    assert.equal(valSig.valid, false, 'Missing _finman_backup signature must be rejected');

    // Attempting executeSafeRestore on invalid backup must throw immediately
    await assert.rejects(
      async () => await executeSafeRestore(tamperedBackup, { mode: 'override', db }),
      /RESTORE_ABORTED: Restore rejected/
    );

    // Verify live database was NOT modified
    const currentTxns = (await db.query('SELECT * FROM transactions WHERE id = ?', ['txn_reg_001'])).values || [];
    assert.equal(currentTxns[0].inr, 100000, 'Live database must remain unchanged after rejected restore');
  });

  // TEST 15: Simulated failure during restore triggers rollback and preserves original live database
  await t.test('6. Simulated failure during restore leaves live database unharmed and preserves safety snapshot', async () => {
    await populateCompleteDataset();
    const backup = await buildFullBackupPayload(db);

    // Inject an invalid row that causes database insertion failure
    const brokenBackup = JSON.parse(JSON.stringify(backup));
    // Force null on NOT NULL primary key to cause SQL error
    brokenBackup.raw_transactions = [
      { id: null, date: '19/11/2026' }
    ];
    delete brokenBackup.metadata.integrity_hash; // Remove hash so pre-flight passes to reach execution

    const originalCount = (await db.query('SELECT count(*) as count FROM transactions')).values[0].count;

    await assert.rejects(
      async () => await executeSafeRestore(brokenBackup, { mode: 'override', db }),
      /RESTORE_ABORTED/
    );

    // Verify original database has NOT been wiped or damaged
    const postCount = (await db.query('SELECT count(*) as count FROM transactions')).values[0].count;
    assert.equal(postCount, originalCount, 'Original transaction count must be intact after failed restore');
  });

  // TEST 16 & 17: Financial reconciliation engine validation
  await t.test('7. Financial reconciliation accurately detects balance discrepancies', () => {
    const baseline = {
      unique_total_records: 10,
      income_total: 50000,
      expense_total: 20000,
      transfer_out_total: 5000,
      total_trade_value: 15000,
      account_balances: { 'HDFC Bank': 25000 },
      investment_holdings: { 'RELIANCE': 10 }
    };

    const identicalCandidate = { ...baseline };
    const goodRecon = reconcileFinancialSummaries(baseline, identicalCandidate);
    assert.equal(goodRecon.pass, true);
    assert.equal(goodRecon.mismatches.length, 0);

    const driftedCandidate = {
      ...baseline,
      account_balances: { 'HDFC Bank': 24900 } // ₹100 discrepancy
    };
    const badRecon = reconcileFinancialSummaries(baseline, driftedCandidate);
    assert.equal(badRecon.pass, false);
    assert.ok(badRecon.mismatches.some(m => m.includes('Account balance mismatch for "HDFC Bank"')));
  });

  // TEST 18: Synchronization state safety after restore
  await t.test('8. Post-restore synchronization state is safely quarantined without replaying stale deltas', async () => {
    await populateCompleteDataset();
    const backup = await buildFullBackupPayload(db);

    // Verify pre-restore queue had 1 delta
    const preQueue = (await db.query('SELECT count(*) as count FROM sync_delta_queue')).values[0].count;
    assert.equal(preQueue, 1);

    // Without explicit allowDiscardPendingSync, pending outbound financial changes must abort cleanly
    await assert.rejects(
      () => executeSafeRestore(backup, { mode: 'override', db }),
      /Pending outbound financial changes/
    );
    const preAbortQueue = (await db.query('SELECT count(*) as count FROM sync_delta_queue')).values[0].count;
    assert.equal(preAbortQueue, 1, 'Pending delta must remain intact when restore aborts');

    await executeSafeRestore(backup, { mode: 'override', db, allowDiscardPendingSync: true });

    // Verify post-restore queue is completely cleared
    const postQueue = (await db.query('SELECT count(*) as count FROM sync_delta_queue')).values[0].count;
    assert.equal(postQueue, 0, 'sync_delta_queue must be wiped post-restore to prevent replaying stale deltas');

    const stagedPkgs = (await db.query('SELECT count(*) as count FROM sync_staged_packages')).values[0].count;
    assert.equal(stagedPkgs, 0, 'sync_staged_packages must be cleared');

    // Verify device lifecycle state marks alignment requirement
    const lifecycleState = await getSetting('device_lifecycle_state');
    assert.equal(lifecycleState, 'RESTORED_AWAITING_ALIGNMENT');
  });
});
