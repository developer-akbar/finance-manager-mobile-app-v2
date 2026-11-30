/**
 * financialReconciliation.js — Deterministic Financial Reconciliation Engine
 *
 * Provides pre-restore and post-restore accounting invariant validation
 * using FinMan's native calculation formulas.
 *
 * Invariants Verified:
 * 1. Double-entry cash balances per account (inflows minus outflows).
 * 2. Total income, expense, and transfer volume.
 * 3. Investment holdings per security symbol (BUY vs SELL quantities).
 * 4. Transfer net integrity (every internal transfer-out maps to a corresponding account credit).
 * 5. Unique financial transaction total.
 */

import { txnAmount } from '../utils/format.js';

/**
 * Computes comprehensive financial summary metrics from transaction datasets.
 *
 * @param {Object} params
 * @param {Array} params.transactions - Regular transactions
 * @param {Array} [params.investment_transactions=[]] - Investment transactions
 * @param {Array} [params.accounts=[]] - List of accounts (objects or strings)
 * @returns {Object} Comprehensive summary metrics
 */
export function computeFinancialSummary({ transactions = [], investment_transactions = [], accounts = [] } = {}) {
  // Merge and deduplicate by ID if both sets provided
  const txnMap = new Map();
  for (const t of (transactions || [])) {
    const id = t.id || t._id || t.ID;
    if (id) txnMap.set(String(id), t);
    else txnMap.set(`anon_${txnMap.size}`, t);
  }
  for (const t of (investment_transactions || [])) {
    const id = t.id || t._id || t.ID;
    if (id) txnMap.set(String(id), t);
    else txnMap.set(`anon_inv_${txnMap.size}`, t);
  }

  const allTxns = Array.from(txnMap.values());
  const accountNames = new Set(
    (accounts || []).map(a => typeof a === 'string' ? a.trim() : (a?.name || '').trim()).filter(Boolean)
  );

  let incomeTotal = 0;
  let expenseTotal = 0;
  let transferOutTotal = 0;
  let totalTradeValue = 0;
  let regularCount = 0;
  let investmentCount = 0;

  const accountBalances = {};
  for (const name of accountNames) {
    accountBalances[name] = 0;
  }

  const investmentHoldings = {}; // symbol -> net quantity

  for (const t of allTxns) {
    const amt = txnAmount(t);
    const type = String(t['Income/Expense'] || t.type || '').trim();
    const acct = String(t.Account || t.account || t.FromAccount || t.from_account || '').trim();
    const dest = String(t.ToAccount || t.to_account || t.destination_account || t.DestinationAccount || t.investment_account || t.InvestmentAccount || t.brokerage || t.Brokerage || '').trim();
    const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
    const isInv = !!(invType || t.Brokerage || t.brokerage || t.SecuritySymbol || t.security_symbol);

    if (isInv) {
      investmentCount++;
      const sym = String(t.SecuritySymbol || t.security_symbol || '').trim().toUpperCase();
      const qty = parseFloat(t.Quantity ?? t.quantity ?? 0) || 0;
      const tradeVal = parseFloat(t.TradeValue ?? t.trade_value ?? (qty * (parseFloat(t.UnitPrice ?? t.unit_price ?? 0) || 0))) || amt;
      totalTradeValue += tradeVal;

      if (sym && qty > 0) {
        if (!investmentHoldings[sym]) investmentHoldings[sym] = 0;
        if (invType === 'BUY') {
          investmentHoldings[sym] = Math.round((investmentHoldings[sym] + qty) * 10000) / 10000;
        } else if (invType === 'SELL') {
          investmentHoldings[sym] = Math.round((investmentHoldings[sym] - qty) * 10000) / 10000;
        }
      }

      // Funding cash account and destination asset/brokerage account
      const fundingAcct = acct;
      const destAcct = dest;

      if (invType === 'BUY') {
        // Cash outflow from funding account
        if (fundingAcct) {
          if (accountBalances[fundingAcct] === undefined) accountBalances[fundingAcct] = 0;
          accountBalances[fundingAcct] = Math.round((accountBalances[fundingAcct] - tradeVal) * 100) / 100;
        }
        // Inflow to destination asset/investment account (if destination is specified and distinct)
        if (destAcct && destAcct !== fundingAcct) {
          if (accountBalances[destAcct] === undefined) accountBalances[destAcct] = 0;
          accountBalances[destAcct] = Math.round((accountBalances[destAcct] + tradeVal) * 100) / 100;
        }
      } else if (invType === 'SELL') {
        // If both destination (receiving) and funding (source) accounts are distinct
        if (destAcct && fundingAcct && destAcct !== fundingAcct) {
          if (accountBalances[destAcct] === undefined) accountBalances[destAcct] = 0;
          accountBalances[destAcct] = Math.round((accountBalances[destAcct] + tradeVal) * 100) / 100;

          if (accountBalances[fundingAcct] === undefined) accountBalances[fundingAcct] = 0;
          accountBalances[fundingAcct] = Math.round((accountBalances[fundingAcct] - tradeVal) * 100) / 100;
        } else {
          // If only one account is specified, cash proceeds arrive in that account
          const receivingAcct = destAcct || fundingAcct;
          if (receivingAcct) {
            if (accountBalances[receivingAcct] === undefined) accountBalances[receivingAcct] = 0;
            accountBalances[receivingAcct] = Math.round((accountBalances[receivingAcct] + tradeVal) * 100) / 100;
          }
        }
      } else if (invType === 'DIVIDEND') {
        const receivingAcct = destAcct || fundingAcct;
        if (receivingAcct) {
          if (accountBalances[receivingAcct] === undefined) accountBalances[receivingAcct] = 0;
          accountBalances[receivingAcct] = Math.round((accountBalances[receivingAcct] + (tradeVal || amt)) * 100) / 100;
        }
        incomeTotal = Math.round((incomeTotal + (tradeVal || amt)) * 100) / 100;
      } else if (invType === 'CHARGE') {
        const chargeAcct = fundingAcct || destAcct;
        if (chargeAcct) {
          if (accountBalances[chargeAcct] === undefined) accountBalances[chargeAcct] = 0;
          accountBalances[chargeAcct] = Math.round((accountBalances[chargeAcct] - Math.abs(tradeVal || amt)) * 100) / 100;
        }
        expenseTotal = Math.round((expenseTotal + Math.abs(tradeVal || amt)) * 100) / 100;
      }
    } else {
      regularCount++;
      if (type === 'Income') {
        incomeTotal = Math.round((incomeTotal + amt) * 100) / 100;
        const target = dest || acct;
        if (target) {
          if (accountBalances[target] === undefined) accountBalances[target] = 0;
          accountBalances[target] = Math.round((accountBalances[target] + amt) * 100) / 100;
        }
      } else if (type === 'Expense') {
        expenseTotal = Math.round((expenseTotal + amt) * 100) / 100;
        const target = acct || dest;
        if (target) {
          if (accountBalances[target] === undefined) accountBalances[target] = 0;
          accountBalances[target] = Math.round((accountBalances[target] - amt) * 100) / 100;
        }
      } else if (type === 'Transfer-Out') {
        transferOutTotal = Math.round((transferOutTotal + amt) * 100) / 100;
        if (acct) {
          if (accountBalances[acct] === undefined) accountBalances[acct] = 0;
          accountBalances[acct] = Math.round((accountBalances[acct] - amt) * 100) / 100;
        }
        if (dest) {
          if (accountBalances[dest] === undefined) accountBalances[dest] = 0;
          accountBalances[dest] = Math.round((accountBalances[dest] + amt) * 100) / 100;
        }
      }
    }
  }

  return {
    total_transactions: regularCount,
    total_investment_transactions: investmentCount,
    unique_total_records: allTxns.length,
    income_total: incomeTotal,
    expense_total: expenseTotal,
    transfer_out_total: transferOutTotal,
    total_trade_value: Math.round(totalTradeValue * 100) / 100,
    account_balances: accountBalances,
    investment_holdings: investmentHoldings
  };
}

/**
 * Reconciles two financial summaries (e.g. pre-restore target vs post-restore actual).
 *
 * @param {Object} baseline - Expected summary
 * @param {Object} candidate - Actual summary
 * @param {Object} [options]
 * @param {number} [options.tolerance=0.01] - Numerical tolerance for float comparison
 * @returns {{ pass: boolean, mismatches: string[], details: Object }}
 */
export function reconcileFinancialSummaries(baseline, candidate, { tolerance = 0.01 } = {}) {
  const mismatches = [];

  if (!baseline || !candidate) {
    return {
      pass: false,
      mismatches: ['Missing baseline or candidate summary object'],
      details: { baseline, candidate }
    };
  }

  // 1. Transaction counts
  if (baseline.unique_total_records !== candidate.unique_total_records) {
    mismatches.push(`Transaction count mismatch: expected ${baseline.unique_total_records}, got ${candidate.unique_total_records}`);
  }

  // 2. Financial totals
  if (Math.abs(baseline.income_total - candidate.income_total) > tolerance) {
    mismatches.push(`Income total mismatch: expected ${baseline.income_total}, got ${candidate.income_total}`);
  }
  if (Math.abs(baseline.expense_total - candidate.expense_total) > tolerance) {
    mismatches.push(`Expense total mismatch: expected ${baseline.expense_total}, got ${candidate.expense_total}`);
  }
  if (Math.abs(baseline.transfer_out_total - candidate.transfer_out_total) > tolerance) {
    mismatches.push(`Transfer total mismatch: expected ${baseline.transfer_out_total}, got ${candidate.transfer_out_total}`);
  }
  if (Math.abs(baseline.total_trade_value - candidate.total_trade_value) > tolerance) {
    mismatches.push(`Trade value total mismatch: expected ${baseline.total_trade_value}, got ${candidate.total_trade_value}`);
  }

  // 3. Account balance verification
  const allAccounts = new Set([
    ...Object.keys(baseline.account_balances || {}),
    ...Object.keys(candidate.account_balances || {})
  ]);

  for (const acct of allAccounts) {
    const baseBal = baseline.account_balances?.[acct] || 0;
    const candBal = candidate.account_balances?.[acct] || 0;
    if (Math.abs(baseBal - candBal) > tolerance) {
      mismatches.push(`Account balance mismatch for "${acct}": expected ${baseBal}, got ${candBal}`);
    }
  }

  // 4. Investment holdings verification
  const allSecurities = new Set([
    ...Object.keys(baseline.investment_holdings || {}),
    ...Object.keys(candidate.investment_holdings || {})
  ]);

  for (const sym of allSecurities) {
    const baseQty = baseline.investment_holdings?.[sym] || 0;
    const candQty = candidate.investment_holdings?.[sym] || 0;
    if (Math.abs(baseQty - candQty) > 0.001) {
      mismatches.push(`Investment quantity mismatch for "${sym}": expected ${baseQty}, got ${candQty}`);
    }
  }

  return {
    pass: mismatches.length === 0,
    mismatches,
    details: { baseline, candidate }
  };
}
