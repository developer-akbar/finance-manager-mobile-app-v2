/**
 * bcp_drp_phase2a_corrective.test.js
 *
 * Dedicated test suite verifying Phase 2A.1 corrective implementations:
 * Task 1 — Shared groups backup and restore in localStorage
 * Task 2 — Investment reconciliation double-entry accounting
 * Task 3 — EMI restore and fast-path re-seeding
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { getDB, closeDB, initDB } from '../database/db.js';
import { buildFullBackupPayload, computeCanonicalIntegrityHash } from '../services/backupEngine.js';
import { validateBackupPayload, executeSafeRestore, validateSharedGroupsSection, rollbackToSafetySnapshot } from '../services/restoreEngine.js';
import { computeFinancialSummary, reconcileFinancialSummaries } from '../services/financialReconciliation.js';
import { loadSavedEmiCalculations, SETTINGS_KEY_SAVED_EMI } from '../utils/emiStorage.js';
import { setSetting, getSetting } from '../database/settings.js';

// Setup fake localStorage for Node.js test environment if undefined
if (typeof globalThis.localStorage === 'undefined') {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(String(k)) ?? null,
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(String(k)),
    clear: () => store.clear(),
    get length() { return store.size; }
  };
}

test('FinMan BCP/DRP Phase 2A.1 — Corrective Verification Suite', async (suite) => {
  let db;

  suite.beforeEach(async () => {
    localStorage.clear();
    await closeDB();
    db = await initDB();
  });

  suite.afterEach(async () => {
    localStorage.clear();
    await closeDB();
  });

  // ══════════════════════════════════════════════════════════════════
  // TASK 1: Shared Groups Backup & Restore
  // ══════════════════════════════════════════════════════════════════

  await suite.test('Task 1.1: Shared groups export and restore round-trip preserves complete structure', async () => {
    const sampleGroups = [
      {
        id: 'grp-trip-2026',
        name: 'Goa Trip 2026',
        emoji: '🏖️',
        currency: 'INR',
        createdAt: '2026-11-20T10:00:00.000Z',
        members: [
          { id: 'm-1', name: 'You (Akbar)', upiId: 'akbar@upi', isYou: true },
          { id: 'm-2', name: 'Rahul', upiId: 'rahul@okaxis', isYou: false },
          { id: 'm-3', name: 'Sneha', upiId: 'sneha@icici', isYou: false }
        ],
        expenses: [
          {
            id: 'exp-1',
            title: 'Resort Stay',
            amount: 15000,
            date: '2026-11-21',
            category: 'Stay',
            paidBy: [{ memberId: 'm-1', amount: 15000 }],
            splitMode: 'equal',
            splits: [
              { memberId: 'm-1', share: 5000 },
              { memberId: 'm-2', share: 5000 },
              { memberId: 'm-3', share: 5000 }
            ]
          }
        ],
        settlements: [
          {
            id: 'set-1',
            fromMemberId: 'm-2',
            toMemberId: 'm-1',
            amount: 5000,
            date: '2026-11-22'
          }
        ]
      }
    ];

    localStorage.setItem('finman_shared_groups', JSON.stringify(sampleGroups));

    // Populate minimal DB so backup is valid
    await db.run('INSERT INTO accounts (id, name, group_name) VALUES (?, ?, ?)', ['acc-1', 'HDFC Bank', 'Bank Accounts']);
    await db.run('INSERT INTO transactions (id, date, inr, amount, type, account) VALUES (?, ?, ?, ?, ?, ?)', [
      'tx-1', '2026-11-20', 100, '100', 'Expense', 'HDFC Bank'
    ]);

    const backup = await buildFullBackupPayload(db);

    // Verify backup contains versioned shared_groups section
    assert.ok(backup.shared_groups, 'shared_groups section must exist in backup');
    assert.equal(backup.shared_groups.version, '1.0.0');
    assert.equal(backup.shared_groups.groups.length, 1);
    assert.equal(backup.shared_groups.groups[0].id, 'grp-trip-2026');
    assert.equal(backup.shared_groups.groups[0].members.length, 3);
    assert.equal(backup.shared_groups.groups[0].expenses.length, 1);
    assert.equal(backup.shared_groups.groups[0].settlements.length, 1);

    // Validate payload passes integrity and structural verification
    const val = await validateBackupPayload(backup);
    assert.equal(val.valid, true);

    // Wipe localStorage to simulate clean new device
    localStorage.removeItem('finman_shared_groups');
    assert.equal(localStorage.getItem('finman_shared_groups'), null);

    // Restore backup
    await executeSafeRestore(backup, { db });

    // Verify restored localStorage content
    const restoredRaw = localStorage.getItem('finman_shared_groups');
    assert.ok(restoredRaw, 'finman_shared_groups must be restored in localStorage');
    const restored = JSON.parse(restoredRaw);
    assert.deepEqual(restored, sampleGroups, 'Restored shared groups must match original data 100%');
  });

  await suite.test('Task 1.2: Older backups without shared_groups do not overwrite existing shared groups', async () => {
    const existingGroups = [
      { id: 'grp-active-1', name: 'Existing Active Group', members: [], expenses: [], settlements: [] }
    ];
    localStorage.setItem('finman_shared_groups', JSON.stringify(existingGroups));

    await db.run('INSERT INTO accounts (id, name) VALUES (?, ?)', ['acc-1', 'HDFC Bank']);
    await db.run('INSERT INTO transactions (id, date, inr, amount, type, account) VALUES (?, ?, ?, ?, ?, ?)', [
      'tx-1', '2026-11-20', 100, '100', 'Expense', 'HDFC Bank'
    ]);

    const olderBackup = await buildFullBackupPayload(db);
    // Simulate older backup without shared_groups section
    delete olderBackup.shared_groups;
    delete olderBackup.metadata.integrity_hash;

    const val = await validateBackupPayload(olderBackup);
    assert.equal(val.valid, true, 'Older backup without shared_groups must be considered valid');

    // Execute restore
    await executeSafeRestore(olderBackup, { db });

    // Existing shared groups must remain untouched
    const current = JSON.parse(localStorage.getItem('finman_shared_groups') || '[]');
    assert.deepEqual(current, existingGroups, 'Existing shared groups must NOT be deleted by older backups');
  });

  await suite.test('Task 1.3: Malformed shared-group payloads are rejected and abort restore', async () => {
    const existingGroups = [{ id: 'grp-safe', name: 'Safe Group' }];
    localStorage.setItem('finman_shared_groups', JSON.stringify(existingGroups));

    await db.run('INSERT INTO accounts (id, name) VALUES (?, ?)', ['acc-1', 'HDFC Bank']);
    const backup = await buildFullBackupPayload(db);

    // Malformed: not an array or object with groups
    const badBackup1 = JSON.parse(JSON.stringify(backup));
    badBackup1.shared_groups = 'invalid_string';
    delete badBackup1.metadata.integrity_hash;

    const val1 = await validateBackupPayload(badBackup1);
    assert.equal(val1.valid, false);
    assert.ok(val1.errors.some(e => e.includes('shared_groups')));

    // Malformed group item missing name and id
    const badBackup2 = JSON.parse(JSON.stringify(backup));
    badBackup2.shared_groups = {
      version: '1.0.0',
      groups: [{ members: 'not_an_array' }] // missing id, name
    };
    delete badBackup2.metadata.integrity_hash;

    const val2 = await validateBackupPayload(badBackup2);
    assert.equal(val2.valid, false);
    assert.ok(val2.errors.some(e => e.includes('missing valid string id')));

    // Attempting restore must throw RESTORE_ABORTED and leave localStorage unchanged
    await assert.rejects(
      async () => await executeSafeRestore(badBackup2, { db }),
      /RESTORE_ABORTED/
    );

    const safeGroups = JSON.parse(localStorage.getItem('finman_shared_groups'));
    assert.deepEqual(safeGroups, existingGroups, 'localStorage must be completely unchanged after abort');
  });

  await suite.test('Task 1.4: Canonical integrity hash detects tampering in ANY shared_groups field', async () => {
    const validGroup = [
      {
        id: 'grp-audit-1',
        name: 'Audit Trip',
        emoji: '✈️',
        currency: 'INR',
        members: [
          { id: 'm-1', name: 'Alice', upiId: 'alice@okhdfc', isYou: true },
          { id: 'm-2', name: 'Bob', upiId: 'bob@okaxis', isYou: false }
        ],
        expenses: [
          {
            id: 'exp-1',
            title: 'Flight Tickets',
            amount: 10000,
            date: '2026-11-20',
            category: 'Travel',
            splitMode: 'equal',
            paidBy: [{ memberId: 'm-1', amount: 10000 }],
            splits: [{ memberId: 'm-1', share: 5000 }, { memberId: 'm-2', share: 5000 }]
          }
        ],
        settlements: [
          {
            id: 'set-1',
            fromMemberId: 'm-2',
            toMemberId: 'm-1',
            amount: 5000,
            date: '2026-11-21'
          }
        ]
      }
    ];

    localStorage.setItem('finman_shared_groups', JSON.stringify(validGroup));
    await db.run('INSERT INTO accounts (id, name) VALUES (?, ?)', ['acc-1', 'HDFC Bank']);
    const backup = await buildFullBackupPayload(db);

    // Initial backup must pass
    const valGood = await validateBackupPayload(backup);
    assert.equal(valGood.valid, true, 'Original untampered backup must pass hash check');

    // 1. Tamper member UPI ID
    const tamperUpi = JSON.parse(JSON.stringify(backup));
    tamperUpi.shared_groups.groups[0].members[0].upiId = 'malicious@fraud';
    const valUpi = await validateBackupPayload(tamperUpi);
    assert.equal(valUpi.valid, false, 'Tampered UPI ID must fail integrity hash');
    assert.ok(valUpi.errors.some(e => e.includes('Integrity hash mismatch')));

    // 2. Tamper member isYou flag
    const tamperIsYou = JSON.parse(JSON.stringify(backup));
    tamperIsYou.shared_groups.groups[0].members[0].isYou = false;
    const valIsYou = await validateBackupPayload(tamperIsYou);
    assert.equal(valIsYou.valid, false, 'Tampered isYou flag must fail integrity hash');

    // 3. Tamper expense splits share
    const tamperSplits = JSON.parse(JSON.stringify(backup));
    tamperSplits.shared_groups.groups[0].expenses[0].splits[1].share = 8000;
    const valSplits = await validateBackupPayload(tamperSplits);
    assert.equal(valSplits.valid, false, 'Tampered expense split must fail integrity hash');

    // 4. Tamper settlement amount
    const tamperSet = JSON.parse(JSON.stringify(backup));
    tamperSet.shared_groups.groups[0].settlements[0].amount = 9999;
    const valSet = await validateBackupPayload(tamperSet);
    assert.equal(valSet.valid, false, 'Tampered settlement amount must fail integrity hash');

    // 5. Tamper group currency
    const tamperCur = JSON.parse(JSON.stringify(backup));
    tamperCur.shared_groups.groups[0].currency = 'USD';
    const valCur = await validateBackupPayload(tamperCur);
    assert.equal(valCur.valid, false, 'Tampered currency must fail integrity hash');
  });

  await suite.test('Task 1.5: Cross-storage restore failure (localStorage quota error) triggers automatic database rollback to safety snapshot', async () => {
    // Populate original database with live data
    await db.run('INSERT INTO accounts (id, name, group_name) VALUES (?, ?, ?)', ['acc-orig-1', 'Original Bank', 'Banks']);
    await db.run('INSERT INTO transactions (id, date, inr, amount, type, account) VALUES (?, ?, ?, ?, ?, ?)', [
      'tx-orig-1', '2026-11-01', 500, '500', 'Expense', 'Original Bank'
    ]);
    const originalSharedGroups = [{ id: 'grp-original', name: 'Original Pre-Restore Group' }];
    localStorage.setItem('finman_shared_groups', JSON.stringify(originalSharedGroups));

    // Create an incoming backup with new accounts and new shared groups
    await db.run('INSERT INTO accounts (id, name, group_name) VALUES (?, ?, ?)', ['acc-new-1', 'New Restored Bank', 'Banks']);
    await db.run('INSERT INTO transactions (id, date, inr, amount, type, account) VALUES (?, ?, ?, ?, ?, ?)', [
      'tx-new-1', '2026-11-20', 2500, '2500', 'Income', 'New Restored Bank'
    ]);
    const newSharedGroups = [{ id: 'grp-new', name: 'New Incoming Group' }];
    localStorage.setItem('finman_shared_groups', JSON.stringify(newSharedGroups));

    const incomingBackup = await buildFullBackupPayload(db);

    // Reset database to original state
    await db.run('DELETE FROM accounts;');
    await db.run('DELETE FROM transactions;');
    await db.run('INSERT INTO accounts (id, name, group_name) VALUES (?, ?, ?)', ['acc-orig-1', 'Original Bank', 'Banks']);
    await db.run('INSERT INTO transactions (id, date, inr, amount, type, account) VALUES (?, ?, ?, ?, ?, ?)', [
      'tx-orig-1', '2026-11-01', 500, '500', 'Expense', 'Original Bank'
    ]);
    localStorage.setItem('finman_shared_groups', JSON.stringify(originalSharedGroups));

    // Simulate localStorage.setItem failure (e.g. QuotaExceededError) during restore of finman_shared_groups
    const realSetItem = localStorage.setItem;
    try {
      localStorage.setItem = (k, v) => {
        if (k === 'finman_shared_groups' && v.includes('New Incoming Group')) {
          const quotaErr = new Error('The quota has been exceeded.');
          quotaErr.name = 'QuotaExceededError';
          quotaErr.code = 22;
          throw quotaErr;
        }
        return realSetItem.call(localStorage, k, v);
      };

      // Attempt restore: must fail, abort, and roll back live database
      await assert.rejects(
        async () => await executeSafeRestore(incomingBackup, { db }),
        /RESTORE_ABORTED: Cross-storage failure restoring shared groups/
      );

      // Verify live database was ROLLED BACK to Original Bank, NOT New Restored Bank
      const accts = (await db.query('SELECT * FROM accounts')).values || [];
      assert.equal(accts.length, 1);
      assert.equal(accts[0].id, 'acc-orig-1');
      assert.equal(accts[0].name, 'Original Bank');

      const txs = (await db.query('SELECT * FROM transactions')).values || [];
      assert.equal(txs.length, 1);
      assert.equal(txs[0].id, 'tx-orig-1');

      // Verify pre-restore shared groups were restored/preserved
      const curShared = JSON.parse(localStorage.getItem('finman_shared_groups'));
      assert.equal(curShared[0].id, 'grp-original');
    } finally {
      localStorage.setItem = realSetItem;
    }
  });

  // ══════════════════════════════════════════════════════════════════
  // TASK 2: Investment Reconciliation Accounting
  // ══════════════════════════════════════════════════════════════════

  await suite.test('Task 2.1: BUY transaction debits funding cash account and credits destination asset account', () => {
    const txns = [];
    const invTxns = [
      {
        id: 'inv-buy-1',
        from_account: 'HDFC Bank',
        to_account: 'Zerodha',
        investment_transaction_type: 'BUY',
        security_symbol: 'INFY',
        quantity: 10,
        unit_price: 1500,
        trade_value: 15000,
        inr: 15000
      }
    ];
    const accounts = ['HDFC Bank', 'Zerodha'];

    const summary = computeFinancialSummary({
      transactions: txns,
      investment_transactions: invTxns,
      accounts
    });

    // Both sides must be asserted:
    assert.equal(summary.account_balances['HDFC Bank'], -15000, 'Funding bank account must decrease by purchase amount');
    assert.equal(summary.account_balances['Zerodha'], 15000, 'Destination brokerage/asset account must increase by purchase amount');

    // Conservation of value:
    const netBal = summary.account_balances['HDFC Bank'] + summary.account_balances['Zerodha'];
    assert.equal(netBal, 0, 'Internal transfer of value must sum to zero');

    // Holdings:
    assert.equal(summary.investment_holdings['INFY'], 10, 'Holdings for INFY must increase by 10 shares');
  });

  await suite.test('Task 2.2: SELL transaction credits receiving cash account and debits source asset account', () => {
    const invTxns = [
      {
        id: 'inv-sell-1',
        from_account: 'Zerodha',
        to_account: 'HDFC Bank',
        investment_transaction_type: 'SELL',
        security_symbol: 'INFY',
        quantity: 10,
        unit_price: 1600,
        trade_value: 16000,
        inr: 16000
      }
    ];
    const accounts = ['HDFC Bank', 'Zerodha'];

    const summary = computeFinancialSummary({
      transactions: [],
      investment_transactions: invTxns,
      accounts
    });

    assert.equal(summary.account_balances['Zerodha'], -16000, 'Source asset account must be debited by proceeds');
    assert.equal(summary.account_balances['HDFC Bank'], 16000, 'Receiving cash account must be credited with proceeds');
    assert.equal(summary.account_balances['Zerodha'] + summary.account_balances['HDFC Bank'], 0, 'Net movement must conserve value');
    assert.equal(summary.investment_holdings['INFY'], -10, 'Holdings must decrease by sold quantity');
  });

  await suite.test('Task 2.3: BUY and SELL with missing destination or single account', () => {
    // 1. BUY with only funding account:
    const buySingle = computeFinancialSummary({
      transactions: [],
      investment_transactions: [
        {
          id: 'buy-single',
          account: 'HDFC Bank',
          investment_transaction_type: 'BUY',
          security_symbol: 'TCS',
          quantity: 5,
          unit_price: 3000,
          trade_value: 15000
        }
      ],
      accounts: ['HDFC Bank']
    });
    assert.equal(buySingle.account_balances['HDFC Bank'], -15000, 'Funding account alone must decrease cash');
    assert.equal(buySingle.investment_holdings['TCS'], 5);

    // 2. BUY with only destination account:
    const buyDestOnly = computeFinancialSummary({
      transactions: [],
      investment_transactions: [
        {
          id: 'buy-dest',
          to_account: 'Zerodha',
          investment_transaction_type: 'BUY',
          security_symbol: 'TCS',
          quantity: 5,
          unit_price: 3000,
          trade_value: 15000
        }
      ],
      accounts: ['Zerodha']
    });
    assert.equal(buyDestOnly.account_balances['Zerodha'], 15000, 'Destination account alone must increase');

    // 3. SELL with single account (e.g. trading cash account inside broker):
    const sellSingle = computeFinancialSummary({
      transactions: [],
      investment_transactions: [
        {
          id: 'sell-single',
          account: 'Zerodha',
          investment_transaction_type: 'SELL',
          security_symbol: 'TCS',
          quantity: 5,
          unit_price: 3200,
          trade_value: 16000
        }
      ],
      accounts: ['Zerodha']
    });
    assert.equal(sellSingle.account_balances['Zerodha'], 16000, 'Single account on SELL receives cash proceeds');
    assert.equal(sellSingle.investment_holdings['TCS'], -5);
  });

  await suite.test('Task 2.4: Dividend and Brokerage charges accounting', () => {
    const summary = computeFinancialSummary({
      transactions: [],
      investment_transactions: [
        {
          id: 'inv-div-1',
          account: 'HDFC Bank',
          investment_transaction_type: 'DIVIDEND',
          inr: 450,
          trade_value: 450
        },
        {
          id: 'inv-chg-1',
          account: 'Zerodha',
          investment_transaction_type: 'CHARGE',
          inr: 23.60,
          trade_value: 23.60
        }
      ],
      accounts: ['HDFC Bank', 'Zerodha']
    });

    assert.equal(summary.account_balances['HDFC Bank'], 450, 'Dividend must credit cash account');
    assert.equal(summary.income_total, 450, 'Dividend must increment income total');

    assert.equal(summary.account_balances['Zerodha'], -23.60, 'Charges must debit account cash');
    assert.equal(summary.expense_total, 23.60, 'Charges must increment expense total');
  });

  await suite.test('Task 2.5: Complex multiple trades conserve value and match accounting model', () => {
    // Scenario:
    // 1. Initial Deposit: Transfer 1,00,000 from Salary (Income) to HDFC Bank
    // 2. Fund Demat: Transfer 50,000 from HDFC Bank to Zerodha
    // 3. Buy 10 RELIANCE @ 2500 = 25,000 using Zerodha cash
    // 4. Buy 10 TCS @ 3000 = 30,000 funded directly from HDFC Bank to Zerodha
    // 5. Sell 5 RELIANCE @ 2700 = 13,500 proceeds to Zerodha cash
    const txns = [
      { id: 't-1', type: 'Income', account: 'HDFC Bank', inr: 100000, amount: '100000' },
      { id: 't-2', type: 'Transfer-Out', from_account: 'HDFC Bank', to_account: 'Zerodha', inr: 50000, amount: '50000' }
    ];

    const invTxns = [
      { id: 'inv-1', investment_transaction_type: 'BUY', account: 'Zerodha', security_symbol: 'RELIANCE', quantity: 10, unit_price: 2500, trade_value: 25000 },
      { id: 'inv-2', investment_transaction_type: 'BUY', from_account: 'HDFC Bank', to_account: 'Zerodha', security_symbol: 'TCS', quantity: 10, unit_price: 3000, trade_value: 30000 },
      { id: 'inv-3', investment_transaction_type: 'SELL', account: 'Zerodha', security_symbol: 'RELIANCE', quantity: 5, unit_price: 2700, trade_value: 13500 }
    ];

    const accounts = ['HDFC Bank', 'Zerodha'];
    const summary = computeFinancialSummary({ transactions: txns, investment_transactions: invTxns, accounts });

    // HDFC Bank balance:
    // + 100,000 (Income)
    // - 50,000 (Transfer to Zerodha)
    // - 30,000 (Buy TCS funded directly from HDFC Bank)
    // Expected HDFC Bank: 20,000
    assert.equal(summary.account_balances['HDFC Bank'], 20000);

    // Zerodha balance:
    // + 50,000 (Transfer from HDFC Bank)
    // - 25,000 (Buy RELIANCE from Zerodha cash)
    // + 30,000 (Buy TCS destination asset inflow)
    // + 13,500 (Sell 5 RELIANCE cash proceeds)
    // Expected Zerodha: 68,500
    assert.equal(summary.account_balances['Zerodha'], 68500);

    // Holdings:
    assert.equal(summary.investment_holdings['RELIANCE'], 5); // 10 bought - 5 sold
    assert.equal(summary.investment_holdings['TCS'], 10);
  });

  await suite.test('Task 2.6: Equivalence check: computeFinancialSummary matches production accounting formulas across BUY, SELL, DIVIDEND, and CHARGE with zero double-counting', () => {
    // Production accounting rules from Accounts.jsx:
    // Income: acct += inr
    // Expense: acct -= inr
    // Transfer-Out: fromAcct -= inr, toAcct += inr
    // BUY (inv): fromAcct -= tradeVal, toAcct += tradeVal
    // SELL (inv): fromAcct -= tradeVal, toAcct += tradeVal (or to receiving cash)
    // DIVIDEND: acct += inr
    // CHARGE: acct -= inr

    const productionComputeBalance = (txnsList, acctName) => {
      let bal = 0;
      for (const t of txnsList) {
        const inr = parseFloat(t.INR || t.inr || t.amount || t.Amount || 0);
        const type = String(t.type || t['Income/Expense'] || '').trim();
        const acct = String(t.Account || t.account || t.FromAccount || t.from_account || '').trim();
        const dest = String(t.ToAccount || t.to_account || '').trim();
        const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
        const tradeVal = parseFloat(t.TradeValue || t.trade_value || (t.quantity && t.unit_price ? t.quantity * t.unit_price : inr));

        if (invType === 'BUY') {
          if (acct === acctName) bal -= tradeVal;
          if (dest && dest !== acct && dest === acctName) bal += tradeVal;
        } else if (invType === 'SELL') {
          if (dest && dest !== acct) {
            if (acct === acctName) bal -= tradeVal;
            if (dest === acctName) bal += tradeVal;
          } else {
            if (acct === acctName) bal += tradeVal;
          }
        } else if (invType === 'DIVIDEND') {
          if ((dest || acct) === acctName) bal += inr;
        } else if (invType === 'CHARGE') {
          if ((acct || dest) === acctName) bal -= inr;
        } else if (type === 'Income') {
          if ((dest || acct) === acctName) bal += inr;
        } else if (type === 'Expense') {
          if ((acct || dest) === acctName) bal -= inr;
        } else if (type === 'Transfer-Out' || type === 'Transfer') {
          if (acct === acctName) bal -= inr;
          if (dest === acctName) bal += inr;
        }
      }
      return bal;
    };

    const comprehensiveTxns = [
      { id: 'tx-1', type: 'Income', account: 'HDFC Bank', inr: 200000, amount: '200000' },
      { id: 'tx-2', type: 'Expense', account: 'HDFC Bank', inr: 15000, amount: '15000' },
      { id: 'tx-3', type: 'Transfer-Out', from_account: 'HDFC Bank', to_account: 'Zerodha', inr: 75000, amount: '75000' },
      { id: 'tx-4', type: 'Transfer-Out', from_account: 'HDFC Bank', to_account: 'Emergency Cash', inr: 20000, amount: '20000' }
    ];

    const comprehensiveInvTxns = [
      { id: 'inv-1', investment_transaction_type: 'BUY', from_account: 'HDFC Bank', to_account: 'Zerodha', security_symbol: 'INFY', quantity: 20, unit_price: 1500, trade_value: 30000 },
      { id: 'inv-2', investment_transaction_type: 'BUY', account: 'Zerodha', security_symbol: 'TCS', quantity: 10, unit_price: 3200, trade_value: 32000 },
      { id: 'inv-3', investment_transaction_type: 'SELL', from_account: 'Zerodha', to_account: 'HDFC Bank', security_symbol: 'INFY', quantity: 10, unit_price: 1600, trade_value: 16000 },
      { id: 'inv-4', investment_transaction_type: 'SELL', account: 'Zerodha', security_symbol: 'TCS', quantity: 5, unit_price: 3400, trade_value: 17000 },
      { id: 'inv-5', investment_transaction_type: 'DIVIDEND', account: 'HDFC Bank', inr: 1200, trade_value: 1200 },
      { id: 'inv-6', investment_transaction_type: 'CHARGE', account: 'Zerodha', inr: 59.50, trade_value: 59.50 }
    ];

    const allTxnsCombined = [...comprehensiveTxns, ...comprehensiveInvTxns];
    const accounts = ['HDFC Bank', 'Zerodha', 'Emergency Cash'];

    const summary = computeFinancialSummary({
      transactions: comprehensiveTxns,
      investment_transactions: comprehensiveInvTxns,
      accounts
    });

    for (const acc of accounts) {
      const prodBal = productionComputeBalance(allTxnsCombined, acc);
      const reconBal = summary.account_balances[acc];
      assert.equal(reconBal, prodBal, `Account balance for "${acc}" in computeFinancialSummary must match production model exactly`);
    }

    // Verify net cash account balances:
    // HDFC Bank: 200,000 (Income) - 15,000 (Expense) - 75,000 (Xfer to Zerodha) - 20,000 (Xfer to Cash) - 30,000 (Buy INFY) + 16,000 (Sell INFY) + 1,200 (Dividend) = 77,200
    // Zerodha: + 75,000 (Xfer from HDFC) + 30,000 (Buy INFY asset) - 32,000 (Buy TCS cash) - 16,000 (Sell INFY asset) + 17,000 (Sell TCS cash) - 59.50 (Charge) = 73,940.50
    // Emergency Cash: + 20,000 (Xfer from HDFC) = 20,000
    // Total sum across all cash & asset accounts = 77,200 + 73,940.50 + 20,000 = 171,140.50
    const totalCashAndAssetBalances = Object.values(summary.account_balances).reduce((sum, b) => sum + b, 0);
    assert.equal(totalCashAndAssetBalances, 171140.50, 'Total account balances must exactly equal net account balances with zero double-counting');

    // Holdings:
    assert.equal(summary.investment_holdings['INFY'], 10); // 20 bought - 10 sold = 10
    assert.equal(summary.investment_holdings['TCS'], 5); // 10 bought - 5 sold = 5
  });

  // ══════════════════════════════════════════════════════════════════
  // TASK 3: EMI Restore Behavior and Fast-Path Re-seeding
  // ══════════════════════════════════════════════════════════════════

  await suite.test('Task 3.1: Saved EMI calculations are restored to DB and re-seeded into localStorage fast-path', async () => {
    const sampleEmi = [
      {
        id: 'emi_home_loan',
        name: 'Home Loan 2026',
        inputs: {
          principal: 5000000,
          annualRate: 8.5,
          tenure: 240,
          tenureType: 'months',
          startDate: '2026-12-01',
          includeGstOnInterest: false,
          processingFee: 10000
        },
        createdAt: '2026-11-20T10:00:00.000Z'
      }
    ];

    // Seed DB settings with EMI calculation
    await setSetting(SETTINGS_KEY_SAVED_EMI, JSON.stringify(sampleEmi), { suppressDeltaQueue: true });
    await db.run('INSERT INTO accounts (id, name) VALUES (?, ?)', ['acc-1', 'HDFC Bank']);

    // Build backup
    const backup = await buildFullBackupPayload(db);
    assert.ok(backup.settings[SETTINGS_KEY_SAVED_EMI], 'Backup must contain finman_saved_emi_calculations');

    // Wipe isolated DB and localStorage
    localStorage.clear();
    await closeDB();
    const freshDb = await initDB();

    assert.equal(localStorage.getItem(SETTINGS_KEY_SAVED_EMI), null, 'localStorage must be empty before restore');

    // Restore backup into fresh DB
    await executeSafeRestore(backup, { db: freshDb });

    // Verify DB has the setting
    const dbValue = await getSetting(SETTINGS_KEY_SAVED_EMI, null);
    assert.ok(dbValue, 'DB settings must contain restored EMI record');

    // Simulate application initialization / reload
    const loadedCalculations = await loadSavedEmiCalculations();
    assert.equal(loadedCalculations.length, 1);
    assert.equal(loadedCalculations[0].name, 'Home Loan 2026');
    assert.equal(loadedCalculations[0].inputs.principal, 5000000);

    // Verify localStorage fast-path is now populated and in sync
    const localFastPath = localStorage.getItem(SETTINGS_KEY_SAVED_EMI);
    assert.ok(localFastPath, 'localStorage fast-path must be populated after restore and load');
    const parsedLocal = JSON.parse(localFastPath);
    assert.equal(parsedLocal.length, 1);
    assert.equal(parsedLocal[0].name, 'Home Loan 2026');
    assert.equal(parsedLocal[0].inputs.principal, 5000000);

    await closeDB();
  });

  await suite.test('Task 4.1: Failed restore rolls back sync queues, staged packages, staged events, locks and peer cursors intact', async () => {
    await db.run('INSERT INTO accounts (id, name) VALUES (?, ?)', ['acc-sync', 'HDFC Bank']);
    await db.run('INSERT INTO sync_delta_queue (event_id, device_id, sequence, timestamp, collection, entity_id, operation, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'evt_pending_rb', 'dev_local', 42, '2026-11-30T10:00:00Z', 'transactions', 'tx_rb_1', 'INSERT', 'PENDING'
    ]);
    await db.run('INSERT INTO sync_staged_packages (package_id, device_id, start_sequence, end_sequence, event_count, package_checksum, staged_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      'pkg_peer_1', 'dev_peer', 10, 11, 2, 'chk_pkg', '2026-11-30T10:00:00Z', 'STAGED'
    ]);
    await db.run('INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, staged_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      'evt_staged_1', 'pkg_peer_1', 'dev_peer', 10, '2026-11-30T10:00:00Z', 'transactions', 'tx_p_1', 'INSERT', '2026-11-30T10:00:00Z', 'STAGED'
    ]);
    await db.run('INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, updated_at, base_snapshot_id) VALUES (?, ?, ?, ?, ?)', [
      'dev_peer', 11, 9, '2026-11-30T10:00:00Z', 'snap_18'
    ]);
    await db.run('INSERT INTO sync_local_state (key, device_id, last_allocated_sequence, last_pushed_sequence, updated_at) VALUES (?, ?, ?, ?, ?)', [
      'device_state', 'dev_local', 42, 41, '2026-11-30T10:00:00Z'
    ]);

    const backup = await buildFullBackupPayload(db);
    // Add shared_groups to trigger localStorage QuotaExceededError AFTER DB/sync tables are replaced/cleared
    backup.shared_groups = [{ id: 'g1', name: 'Trip' }];
    const origSetItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (k, v) => {
      if (k === 'finman_shared_groups') throw new Error('Simulated QuotaExceededError');
      return origSetItem.call(globalThis.localStorage, k, v);
    };
    try {
      await assert.rejects(
        () => executeSafeRestore(backup, { mode: 'override', db, allowDiscardPendingSync: true }),
        /RESTORE_ABORTED/
      );
    } finally {
      globalThis.localStorage.setItem = origSetItem;
    }

    assert.equal((await db.query('SELECT count(*) as c FROM sync_delta_queue')).values[0].c, 1);
    assert.equal((await db.query('SELECT count(*) as c FROM sync_staged_packages')).values[0].c, 1);
    assert.equal((await db.query('SELECT count(*) as c FROM sync_staged_events')).values[0].c, 1);
    const peerRow = (await db.query('SELECT last_staged_sequence, last_reconciled_sequence FROM sync_peer_state WHERE peer_device_id = ?', ['dev_peer'])).values[0];
    assert.equal(peerRow.last_staged_sequence, 11);
    assert.equal(peerRow.last_reconciled_sequence, 9);
    const localRow = (await db.query('SELECT last_allocated_sequence, last_pushed_sequence FROM sync_local_state WHERE key = ?', ['device_state'])).values[0];
    assert.equal(localRow.last_allocated_sequence, 42);
    assert.equal(localRow.last_pushed_sequence, 41);
  });
});
