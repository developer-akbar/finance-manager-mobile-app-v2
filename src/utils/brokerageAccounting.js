import { activeHoldingsData } from '../database/holdingsData.js';
import { parseDate, toInputDate } from './format.js';

export function normalizeSymbol(sym) {
  let s = String(sym || '').trim().toUpperCase();
  if (s.includes('ESDD')) {
    s = s.replace('ESDD', 'ESDS');
  }
  return s;
}

/**
 * Parse individual transaction fields and attributes for investment transactions.
 * Prioritizes canonical investment fields and uses pipe descriptions only as fallback.
 */
export function parseTxnFields(t) {
  if (!t) return null;
  const desc = String(t.Description || t.description || '').trim();
  const type = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim();
  const isShareMarketTxn = 
    String(t.Account || t.account || '').trim() === 'Share Market' ||
    String(t.FromAccount || t.from_account || '').trim() === 'Share Market' ||
    String(t.ToAccount || t.to_account || '').trim() === 'Share Market' ||
    !!(t.Brokerage || t.brokerage);

  if (type === 'RECONCILIATION' || desc.startsWith('RECONCILIATION')) {
    let broker = String(t.Brokerage || t.brokerage || '').trim();
    let cashImpact = parseFloat(t.CashImpact !== undefined && t.CashImpact !== '' ? t.CashImpact : (t.cash_impact !== undefined && t.cash_impact !== '' ? t.cash_impact : (t.INR || t.inr || t.Amount || t.amount || 0)));
    if (desc.includes('|')) {
      const parts = desc.split('|').map(p => p.trim());
      parts.forEach(p => {
        const m = p.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
        if (m) {
          if (m[1] === 'Broker' || m[1] === 'Brokerage') broker = m[2].trim();
          if (m[1] === 'Amount' || m[1] === 'CashImpact') cashImpact = parseFloat(m[2].trim());
        }
      });
    }
    if (!broker && isShareMarketTxn) {
      broker = String(t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim();
    }
    return {
      type: 'RECONCILIATION',
      brokerage: broker,
      symbol: '',
      qty: 0,
      cost: 0,
      costBasis: 0,
      cashImpact,
      realizedPnL: 0,
      activeHolding: 'NO',
      isRecon: true
    };
  }

  if (type) {
    const isRecon = desc.includes('EntryDate=UNKNOWN') || desc.includes('historical position closure') || desc.includes('Source=CurrentP&L') || desc.includes('reconciliation');
    const parsedQty = parseFloat(t.Quantity || t.quantity || t.Units || t.units || 0);
    let parsedCost = parseFloat(t.TradeValue || t.trade_value || 0);
    if (!parsedCost && parsedQty > 0) {
      const uPrice = parseFloat(t.UnitPrice || t.unit_price || t.price || 0);
      if (uPrice > 0) parsedCost = parsedQty * uPrice;
    }
    return {
      type,
      brokerage: String(t.Brokerage || t.brokerage || t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim(),
      symbol: normalizeSymbol(t.SecuritySymbol || t.security_symbol || t.Note || t.note || ''),
      qty: parsedQty,
      cost: parsedCost,
      costBasis: parseFloat(t.CostBasis || t.cost_basis || 0),
      cashImpact: isRecon ? 0 : parseFloat(t.CashImpact !== undefined && t.CashImpact !== '' ? t.CashImpact : (t.cash_impact !== undefined && t.cash_impact !== '' ? t.cash_impact : (t.INR || t.inr || t.Amount || t.amount || 0))),
      realizedPnL: parseFloat(t.RealizedPnl || t.realized_pnl || 0),
      activeHolding: desc.includes('ActiveHolding=NO') || String(t.Note || t.note || '').includes('ActiveHolding=NO') ? 'NO' : 'YES',
      isRecon
    };
  }
  
  const investmentTypes = new Set(['BUY', 'BUY_RECON', 'SELL', 'OPENING_LOT', 'BONUS', 'POSITION_STATUS', 'REALIZED_PNL', 'CHARGE', 'OTHER_CREDIT_DEBIT', 'FUNDING', 'WITHDRAWAL', 'DIVIDEND', 'RECONCILIATION']);
  
  if (desc.includes('|')) {
    const parts = desc.split('|').map(p => p.trim());
    const parsedType = parts[0];
    if (investmentTypes.has(parsedType) || parsedType === 'BUY_RECON') {
      const fields = {};
      parts.forEach(p => {
        const m = p.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
        if (m) fields[m[1]] = m[2].trim();
      });
      
      const broker = fields.Broker || fields.Brokerage || (isShareMarketTxn ? String(t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim() : '');
      const symbol = normalizeSymbol(fields.Symbol || String(t.Note || t.note || ''));
      const qty = parseFloat(fields.Qty || fields.Quantity || 0);
      const cost = parseFloat(fields.Cost || fields.CostBasis || fields.TradeValue || (fields.Price ? qty * parseFloat(fields.Price) : 0) || 0);
      const costBasis = parseFloat(fields.CostBasis || 0);
      const realizedPnL = parseFloat(fields.RealizedPL || fields.RealizedPnL || 0);
      const activeHolding = fields.ActiveHolding || (desc.includes('ActiveHolding=NO') ? 'NO' : 'YES');
      const isRecon = parsedType === 'BUY_RECON' || parsedType === 'RECONCILIATION' || desc.includes('EntryDate=UNKNOWN') || desc.includes('historical position closure') || desc.includes('Source=CurrentP&L') || desc.includes('reconciliation');
      
      let cashImpact = parseFloat(t.INR || t.inr || t.Amount || t.amount || 0);
      if (parsedType === 'RECONCILIATION') {
        cashImpact = parseFloat(fields.Amount || fields.CashImpact || t.INR || t.inr || t.Amount || t.amount || 0);
      } else if (isRecon) {
        cashImpact = 0;
      }

      return {
        type: parsedType,
        brokerage: broker,
        symbol,
        qty,
        cost,
        costBasis,
        cashImpact,
        realizedPnL,
        activeHolding,
        isRecon
      };
    }
  }
  
  const broker = isShareMarketTxn ? String(t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim() : '';
  const symbol = isShareMarketTxn ? normalizeSymbol(t.Note || t.note || '') : '';
  const isRecon = desc.includes('reconciliation') || desc.includes('BUY_RECON') || desc.includes('EntryDate=UNKNOWN');

  return {
    type: String(t.InvestmentTransactionType || t.investment_transaction_type || t.Category || t.category || '').trim(),
    brokerage: broker,
    symbol,
    qty: 0,
    cost: 0,
    costBasis: 0,
    cashImpact: isRecon ? 0 : parseFloat(t.INR || t.inr || t.Amount || t.amount || 0),
    realizedPnL: 0,
    activeHolding: 'YES',
    isRecon
  };
}

/**
 * Single Authoritative Brokerage Accounting Function
 * Dynamically aggregates brokerages without hardcoding.
 */
export function calculateBrokerageState(txns = [], brokerConfigList = [], settings = {}) {
  const brokerages = new Set(brokerConfigList.map(b => b.name || b).filter(Boolean));

  txns.forEach(t => {
    const isSM = String(t.Account || t.account || '').trim() === 'Share Market' ||
      String(t.FromAccount || t.from_account || '').trim() === 'Share Market' ||
      String(t.ToAccount || t.to_account || '').trim() === 'Share Market';
    if (isSM) {
      const sub = String(t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim();
      if (sub) brokerages.add(sub);
      const f = parseTxnFields(t);
      if (f && f.brokerage) brokerages.add(f.brokerage);
    }
  });

  const results = {};
  let holdingsPrices = {};
  try {
    holdingsPrices = JSON.parse(settings.holdings_prices || '{}');
  } catch {}

  brokerages.forEach(broker => {
    if (!broker || broker === 'Share Market') return;

    // Filter broker transactions
    const brokerTxns = txns.filter(t => {
      const isSM = String(t.Account || t.account || '').trim() === 'Share Market' ||
        String(t.FromAccount || t.from_account || '').trim() === 'Share Market' ||
        String(t.ToAccount || t.to_account || '').trim() === 'Share Market';
      if (!isSM) return false;
      const sub = String(t.SubAccount || t.sub_account || t.FromSubAccount || t.from_sub_account || t.ToSubAccount || t.to_sub_account || '').trim();
      const f = parseTxnFields(t);
      return (f && f.brokerage === broker) || (sub === broker);
    });

    // 1. Brokerage Cash Ledger (Genuine Cash Movements Only)
    let cashBalance = 0;
    let bankFunding = 0;
    let bankWithdrawals = 0;
    let genuineBuyCash = 0;
    let genuineSellCash = 0;
    let charges = 0;
    let otherCreditDebit = 0;
    let reconciliationCash = 0;

    // 2. Realized P&L & Performance
    let grossRealizedGains = 0;
    let grossRealizedLosses = 0;

    brokerTxns.forEach(t => {
      const f = parseTxnFields(t);
      if (!f) return;
      const desc = String(t.Description || t.description || '').trim();
      const note = String(t.Note || t.note || '').trim();
      const type = String(t['Income/Expense'] || t.type || '').trim();
      const acct = String(t.Account || t.account || t.FromAccount || t.from_account || '').trim();
      const dest = String(t.ToAccount || t.to_account || '').trim();
      const inr = parseFloat(t.INR || t.inr || t.Amount || t.amount || 0);

      // --- Cash Ledger Rules ---
      if (f.type === 'RECONCILIATION' || desc.startsWith('RECONCILIATION')) {
        reconciliationCash += f.cashImpact;
        cashBalance += f.cashImpact;
      } else if (f.type === 'BUY' && !f.isRecon) {
        genuineBuyCash += inr;
        cashBalance -= inr;
      } else if (f.type === 'SELL') {
        genuineSellCash += inr;
        cashBalance += inr;
      } else if (f.type === 'CHARGE' || note.endsWith('Brokerage Charges') || note === 'Zerodha Charges' || desc.includes('trading charges') || (t.Tags && String(t.Tags).includes('|CHARGE'))) {
        const debitAmt = inr < 0 ? inr : -Math.abs(inr);
        charges += debitAmt;
        cashBalance += debitAmt;
      } else if (type === 'Expense') {
        charges -= inr;
        cashBalance -= inr;
      } else if (f.type === 'OTHER_CREDIT_DEBIT' || note === 'Other Credit & Debit') {
        otherCreditDebit += inr;
        cashBalance += inr;
      } else if (type === 'Transfer-Out' || type.toLowerCase() === 'transfer') {
        if (acct !== 'Share Market' && dest === 'Share Market') {
          bankFunding += inr;
          cashBalance += inr;
        } else if (acct === 'Share Market' && dest !== 'Share Market') {
          bankWithdrawals += inr;
          cashBalance -= inr;
        }
      }

      // --- Performance / Realized P&L Rules ---
      if (f.type === 'REALIZED_PNL') {
        if (f.realizedPnL > 0) grossRealizedGains += f.realizedPnL;
        else grossRealizedLosses += f.realizedPnL;
      } else if (f.type === 'SELL') {
        const pnl = f.realizedPnL !== undefined && f.realizedPnL !== 0
          ? f.realizedPnL
          : ((f.cashImpact || inr) - f.costBasis);
        if (pnl > 0) grossRealizedGains += pnl;
        else if (pnl < 0) grossRealizedLosses += pnl;
      } else if (note === 'Zerodha Gains') {
        grossRealizedGains += inr;
      } else if (note === 'Zerodha Losses') {
        grossRealizedLosses += inr;
      } else if (desc.includes('Realized P&L reconciliation')) {
        if (inr > 0) grossRealizedGains += inr;
        else grossRealizedLosses += inr;
      }
    });

    const grossRealizedPnL = grossRealizedGains + grossRealizedLosses;
    const netTradingPnL = grossRealizedPnL + charges + otherCreditDebit;

    // 3. Security Positions & Cost Basis
    const holdings = {};
    const chronologicalTxns = [...brokerTxns].sort((a, b) => {
      const da = parseDate(a.date || a.Date);
      const db = parseDate(b.date || b.Date);
      return da.getTime() - db.getTime();
    });

    chronologicalTxns.forEach(t => {
      const f = parseTxnFields(t);
      if (!f) return;
      const isTrade = f.type === 'BUY' || f.type === 'BUY_RECON' || f.type === 'SELL' || f.type === 'OPENING_LOT' || f.type === 'BONUS';
      const txnDate = t.date || t.Date || '';

      if (isTrade && f.symbol) {
        if (!holdings[f.symbol]) {
          holdings[f.symbol] = {
            symbol: f.symbol,
            qty: 0,
            buyQty: 0,
            sellQty: 0,
            buyCost: 0,
            soldCostBasis: 0,
            activeStatus: null,
            realizedPnL: 0,
            totalProceeds: 0,
            txns: [],
            buyLots: [],
            firstBuyDate: '',
            lastTransactionDate: '',
            exitDate: ''
          };
        }
        const h = holdings[f.symbol];
        h.txns.push(t);
        if (txnDate) h.lastTransactionDate = txnDate;

        if (f.type === 'BUY' || f.type === 'BUY_RECON' || f.type === 'OPENING_LOT' || f.type === 'BONUS') {
          if (!h.firstBuyDate && txnDate) h.firstBuyDate = txnDate;
          const lotCost = f.type === 'BONUS' ? 0 : ((f.costBasis > 0) ? f.costBasis : f.cost);
          h.qty += f.qty;
          h.buyQty += f.qty;
          h.buyCost += lotCost;
          h.buyLots.push({
            transactionId: t.id || t._id || `${f.symbol}-lot-${h.buyLots.length + 1}`,
            date: txnDate,
            units: f.qty,
            remainingUnits: f.qty,
            unitCost: f.qty > 0 ? lotCost / f.qty : 0,
            costBasis: lotCost,
            remainingCostBasis: lotCost,
            ownershipTag: 'PERSONAL'
          });
        } else if (f.type === 'SELL') {
          if (txnDate) h.exitDate = txnDate;
          h.qty -= f.qty;
          h.sellQty += f.qty;

          // FIFO lot consumption across open BUY lots
          let toConsume = f.qty;
          let fifoConsumedCost = 0;
          for (const lot of h.buyLots) {
            if (lot.remainingUnits <= 1e-6) continue;
            if (toConsume <= 1e-6) break;
            const isFull = toConsume >= lot.remainingUnits - 1e-6;
            const takeUnits = isFull ? lot.remainingUnits : toConsume;
            const lotRemCost = lot.remainingCostBasis ?? (lot.remainingUnits * lot.unitCost);
            const takeCost = isFull ? lotRemCost : ((takeUnits / lot.remainingUnits) * lotRemCost);
            lot.remainingUnits = Math.max(0, lot.remainingUnits - takeUnits);
            lot.remainingCostBasis = Math.max(0, lotRemCost - takeCost);
            fifoConsumedCost += takeCost;
            toConsume = Math.max(0, toConsume - takeUnits);
          }

          const effectiveSoldCost = fifoConsumedCost > 0 ? Math.round(fifoConsumedCost * 100) / 100 : f.costBasis;
          h.soldCostBasis += effectiveSoldCost;
          const netProceeds = f.cashImpact || f.cost || parseFloat(t.INR || t.inr || t.Amount || t.amount || 0);
          const pnl = (f.realizedPnL !== undefined && f.realizedPnL !== 0)
            ? f.realizedPnL
            : (effectiveSoldCost > 0 ? Math.round((netProceeds - effectiveSoldCost) * 100) / 100 : 0);
          h.realizedPnL = (h.realizedPnL || 0) + pnl;
          h.totalProceeds = (h.totalProceeds || 0) + netProceeds;
        }
      } else if (f.type === 'POSITION_STATUS' && f.symbol) {
        if (!holdings[f.symbol]) {
          holdings[f.symbol] = {
            symbol: f.symbol,
            qty: 0,
            buyQty: 0,
            sellQty: 0,
            buyCost: 0,
            soldCostBasis: 0,
            activeStatus: null,
            realizedPnL: 0,
            totalProceeds: 0,
            txns: [],
            buyLots: [],
            firstBuyDate: '',
            lastTransactionDate: '',
            exitDate: ''
          };
        }
        if (f.activeHolding === 'NO') {
          holdings[f.symbol].activeStatus = 'NO';
        }
      }
    });

    let investedCost = 0;
    let currentMarketValue = 0;
    const activeHoldings = [];
    const redeemedHoldings = [];

    Object.values(holdings).forEach(h => {
      const isActive = h.qty > 0 && h.activeStatus !== 'NO';
      if (isActive) {
        const cost = h.buyCost - h.soldCostBasis;
        investedCost += cost;

        let price = holdingsPrices[h.symbol] || 0;
        if (price === 0) {
          const dbHold = activeHoldingsData[h.symbol];
          if (dbHold) {
            price = dbHold.currentValue / dbHold.quantity;
          } else {
            price = cost / h.qty;
          }
        }

        const value = h.qty * price;
        currentMarketValue += value;

        activeHoldings.push({
          symbol: h.symbol,
          qty: h.qty,
          investedCost: cost,
          currentPrice: price,
          currentValue: value,
          unrealizedPnL: value - cost,
          buyCost: h.buyCost,
          soldCostBasis: h.soldCostBasis,
          realizedPnL: h.realizedPnL || 0,
          txns: h.txns || [],
          buyLots: h.buyLots || [],
          firstBuyDate: h.firstBuyDate || '',
          lastTransactionDate: h.lastTransactionDate || ''
        });
      } else {
        const exitedQty = h.sellQty || h.buyQty || h.qty || 0;
        redeemedHoldings.push({
          symbol: h.symbol,
          qty: 0,
          exitedQty,
          buyCost: h.buyCost,
          soldCostBasis: h.soldCostBasis,
          realizedPnL: h.realizedPnL || 0,
          totalProceeds: h.totalProceeds || 0,
          txns: h.txns || [],
          buyLots: h.buyLots || [],
          firstBuyDate: h.firstBuyDate || '',
          exitDate: h.exitDate || h.lastTransactionDate || '',
          lastTransactionDate: h.exitDate || h.lastTransactionDate || ''
        });
      }
    });

    let totalPortfolioValue = cashBalance + currentMarketValue;

    const config = brokerConfigList.find(b => (b.name || b) === broker);
    if (config && config.totalValue) {
      totalPortfolioValue = parseFloat(config.totalValue);
    }

    const unrealizedPnL = currentMarketValue - investedCost;

    results[broker] = {
      broker,
      cash: cashBalance,
      cashBalance,
      bankFunding,
      bankWithdrawals,
      genuineBuyCash,
      genuineSellCash,
      charges,
      otherCreditDebit,
      reconciliationCash,
      investedCost,
      currentValue: currentMarketValue,
      currentMarketValue,
      totalValue: totalPortfolioValue,
      totalPortfolioValue,
      unrealizedPnL,
      grossRealizedGains,
      grossRealizedLosses,
      grossRealizedPnL,
      netTradingPnL,
      activeHoldings,
      redeemedHoldings,
      activeCount: activeHoldings.length,
      redeemedCount: redeemedHoldings.length
    };
  });

  return results;
}

/**
 * Deterministically resolves the investment holding account, funding/settlement bank account,
 * and platform/subaccount for an investment transaction.
 *
 * BUY:
 * - Investment Account: holding account (ToAccount / investment parent)
 * - Funding Account: bank/cash source account (FromAccount)
 * - Platform / Subaccount: SubAccount / Brokerage / ToSubAccount
 *
 * SELL:
 * - Investment Account: holding account (FromAccount / investment parent)
 * - Settlement Account: bank/cash destination account (ToAccount)
 * - Platform / Subaccount: SubAccount / Brokerage / FromSubAccount
 */
export function resolveInvestmentAccounts(t, accounts = []) {
  if (!t) return { investmentAccount: '', bankAccount: '', subAccount: '', invType: 'BUY' };

  const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase() || 'BUY';

  // 1. If explicit investment account is already stored, it is authoritative!
  let explicitInvAcct = String(t.InvestmentAccount || t.investment_account || '').trim();

  const invAcctNames = new Set(
    (accounts || [])
      .filter(a => a.group?.toLowerCase() === 'investments' || ['mutual funds tax saver', 'liquid mutual funds', 'share market'].includes((a.name || '').toLowerCase()))
      .map(a => (a.name || '').toLowerCase())
  );
  if (invAcctNames.size === 0) {
    invAcctNames.add('mutual funds tax saver');
    invAcctNames.add('liquid mutual funds');
    invAcctNames.add('share market');
  }

  const toAcct = String(t.ToAccount || t.to_account || '').trim();
  const fromAcct = String(t.FromAccount || t.from_account || '').trim();
  const acct = String(t.Account || t.account || '').trim();
  const cat = String(t.Category || t.category || '').trim();

  let investmentAccount = explicitInvAcct;
  let bankAccount = ''; // fundingAccount for BUY, settlementAccount for SELL

  if (!investmentAccount) {
    if (invType === 'BUY') {
      // In BUY: ToAccount is the holding asset account
      if (toAcct && invAcctNames.has(toAcct.toLowerCase())) {
        investmentAccount = toAcct;
      } else if (acct && invAcctNames.has(acct.toLowerCase())) {
        investmentAccount = acct;
      } else if (fromAcct && invAcctNames.has(fromAcct.toLowerCase())) {
        investmentAccount = fromAcct;
      } else if (cat && invAcctNames.has(cat.toLowerCase())) {
        investmentAccount = cat;
      } else {
        investmentAccount = toAcct || acct || fromAcct || 'Liquid Mutual Funds';
      }
    } else {
      // In SELL: FromAccount is the holding asset account
      if (fromAcct && invAcctNames.has(fromAcct.toLowerCase())) {
        investmentAccount = fromAcct;
      } else if (acct && invAcctNames.has(acct.toLowerCase())) {
        investmentAccount = acct;
      } else if (toAcct && invAcctNames.has(toAcct.toLowerCase())) {
        investmentAccount = toAcct;
      } else if (cat && invAcctNames.has(cat.toLowerCase())) {
        investmentAccount = cat;
      } else {
        investmentAccount = fromAcct || acct || toAcct || 'Liquid Mutual Funds';
      }
    }
  }

  // Resolve funding/settlement bank account
  if (invType === 'BUY') {
    if (fromAcct && fromAcct.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(fromAcct.toLowerCase())) {
      bankAccount = fromAcct;
    } else if (acct && acct.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(acct.toLowerCase())) {
      bankAccount = acct;
    } else if (cat && cat.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(cat.toLowerCase())) {
      bankAccount = cat;
    }
  } else {
    if (toAcct && toAcct.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(toAcct.toLowerCase())) {
      bankAccount = toAcct;
    } else if (cat && cat.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(cat.toLowerCase())) {
      bankAccount = cat;
    } else if (acct && acct.toLowerCase() !== investmentAccount.toLowerCase() && !invAcctNames.has(acct.toLowerCase())) {
      bankAccount = acct;
    }
  }

  // Exact casing match from accounts configuration
  const matchedInv = (accounts || []).find(a => (a.name || '').toLowerCase() === investmentAccount.toLowerCase());
  if (matchedInv) investmentAccount = matchedInv.name;

  const matchedBank = (accounts || []).find(a => (a.name || '').toLowerCase() === bankAccount.toLowerCase());
  if (matchedBank) bankAccount = matchedBank.name;

  const subAccount = resolveInvestmentSubAccount(t, investmentAccount) || String(
    t.SubAccount || t.sub_account ||
    (invType === 'BUY' ? (t.ToSubAccount || t.to_sub_account) : (t.FromSubAccount || t.from_sub_account)) ||
    t.Brokerage || t.brokerage ||
    t.ToSubAccount || t.to_sub_account ||
    t.FromSubAccount || t.from_sub_account || ''
  ).trim();

  return { investmentAccount, bankAccount, subAccount, invType };
}

/**
 * Canonical resolution of platform/subaccount for investment transactions.
 * Resolves explicit fields first, then CAS/platform markers, then heuristics.
 */
export function resolveInvestmentSubAccount(t, parentAsset) {
  if (!t) return null;
  const parent = parentAsset || String(t.InvestmentAccount || t.investment_account || t.Account || t.ToAccount || t.FromAccount || '').trim();

  const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
  const sub = String(
    t.SubAccount || t.sub_account ||
    (invType === 'BUY' ? (t.ToSubAccount || t.to_sub_account) : (t.FromSubAccount || t.from_sub_account)) ||
    t.Brokerage || t.brokerage ||
    t.ToSubAccount || t.to_sub_account ||
    t.FromSubAccount || t.from_sub_account || ''
  ).trim();
  if (sub && sub !== 'Default') return sub;

  const f = parseTxnFields(t);
  const broker = String(f?.brokerage || '').trim();
  if (broker && broker !== 'Default') return broker;

  const src = String(t.Source || t.source || '').trim();
  if (src.includes('CAS') || src.includes('CAMS')) {
    return 'Ak ETMoney';
  }

  const note = String(t.Note || t.note || '').toLowerCase();
  const desc = String(t.Description || t.description || '').toLowerCase();
  const combined = `${note} ${desc}`;

  const parentLower = String(parent || '').toLowerCase();

  if (parentLower.includes('share market') || parentLower === 'share market') {
    if (combined.includes('groww') || combined.includes('fareeda')) return 'Fareeda Groww';
    return 'Zerodha';
  }

  if (parentLower.includes('tax saver') || parentLower === 'mutual funds tax saver') {
    return 'Ak ETMoney';
  }

  if (parentLower.includes('liquid') || parentLower === 'liquid mutual funds') {
    if (combined.includes('ammi grow') || combined.includes('ammi')) return 'Ammi Groww';
    if (combined.includes('fareeda') && combined.includes('groww')) return 'Fareeda Groww';
    if (combined.includes('fareeda') && combined.includes('etmoney')) return 'Fareeda ETMoney';
    if (combined.includes('scripbox')) return 'Scripbox';
    if (combined.includes('groww')) return 'Fareeda Groww';
    if (t.InvestmentTransactionType || t.SecurityISIN) return 'Ak ETMoney';
    return null;
  }

  return null;
}

/**
 * Brokerage & statutory charges engine based on Groww published rules.
 * Supports Equity Shares, ETFs, and Mutual Funds for both BUY and SELL transactions.
 */
export function calculateGrowwCharges({
  invType = 'BUY',
  tradeVal = 0,
  securitySymbol = '',
  securityISIN = '',
  investmentAccount = '',
  exchange = 'NSE',
  date = '',
  existingTransactions = [],
  currentTransactionId = null,
  alreadyDebitedToday = false,
  owner = ''
}) {
  const val = parseFloat(tradeVal) || 0;
  if (val <= 0) {
    return {
      brokerageCharges: 0,
      exchangeCharges: 0,
      sttCharges: 0,
      sebiCharges: 0,
      stampDutyCharges: 0,
      gstCharges: 0,
      dpCharges: 0,
      growwDpCharges: 0,
      cdslCharges: 0,
      otherCharges: 0,
      platformCharges: 0,
      governmentCharges: 0,
      totalCharges: 0
    };
  }

  const symUpper = String(securitySymbol || '').trim().toUpperCase();
  const isinUpper = String(securityISIN || '').trim().toUpperCase();
  const acctLower = String(investmentAccount || '').toLowerCase();
  const type = String(invType || 'BUY').trim().toUpperCase();

  const isMF = acctLower.includes('mutual fund') ||
    (isinUpper.startsWith('INF') && !symUpper.includes('BEES') && !symUpper.includes('ETF'));

  const isETF = symUpper.endsWith('BEES') ||
    symUpper.includes('ETF') ||
    (symUpper.includes('GOLD') && symUpper.includes('BEES')) ||
    symUpper.includes('SILVERBEES');

  const isBSE = String(exchange || '').toUpperCase() === 'BSE';

  // Check if DP charge was already debited for this ISIN on the same trading day
  let isAlreadyDebited = Boolean(alreadyDebitedToday);
  if (!isAlreadyDebited && type === 'SELL' && date && Array.isArray(existingTransactions) && existingTransactions.length > 0) {
    const targetDate = toInputDate(date);
    const targetISIN = isinUpper;
    const targetSym = symUpper;
    const currentId = currentTransactionId ? String(currentTransactionId) : null;

    if (targetDate && (targetISIN || targetSym)) {
      for (const t of existingTransactions) {
        const tId = String(t.id || t._id || '');
        if (currentId && tId === currentId) continue;

        const tDate = toInputDate(t.Date || t.date || '');
        if (tDate !== targetDate) continue;

        const tType = String(t.InvestmentTransactionType || t.investment_transaction_type || t.Type || t.type || '').toUpperCase();
        if (!tType.includes('SELL')) continue;

        const tISIN = String(t.SecurityISIN || t.security_isin || t.securityISIN || '').trim().toUpperCase();
        const tSym = String(t.SecuritySymbol || t.security_symbol || t.securitySymbol || '').trim().toUpperCase();

        const isSameISIN = Boolean(
          (targetISIN && tISIN && targetISIN === tISIN) ||
          (targetSym && tSym && targetSym === tSym)
        );

        if (isSameISIN) {
          const tDP = parseFloat(t.DPCharges !== undefined && t.DPCharges !== '' ? t.DPCharges : (t.dp_charges !== undefined && t.dp_charges !== '' ? t.dp_charges : 0)) || 0;
          if (tDP > 0) {
            isAlreadyDebited = true;
            break;
          }
        }
      }
    }
  }

  // CDSL rate: ₹3.25 per applicable ISIN debit per trading day
  const cdslRate = 3.25;

  // On delivery SELL from Demat:
  // 1. Groww DP Charges (Platform): ₹16.50 (for trade value >= ₹100; ₹0 if < ₹100).
  // 2. CDSL DP Charges (Depository / Statutory): ₹3.25.
  // Applied once per ISIN per trading day.
  const standardGrowwDP = (isAlreadyDebited || val < 100) ? 0 : 16.50;
  const standardCdslDP = isAlreadyDebited ? 0 : cdslRate;

  let brokerage = 0;
  let stt = 0;
  let exchangeCharges = 0;
  let sebi = 0;
  let stampDuty = 0;
  let gst = 0;
  let dpCharges = 0;
  let cdslCharges = 0;
  let other = 0;

  if (isMF) {
    // Mutual Funds: Zero brokerage, Zero STT, Zero exchange charges
    // Stamp duty: 0.005% on BUY
    brokerage = 0;
    stt = 0;
    exchangeCharges = 0;
    sebi = 0;
    stampDuty = type === 'BUY' ? Math.round(val * 0.00005 * 100) / 100 : 0;
    gst = 0;
    dpCharges = 0;
    cdslCharges = 0;
    other = 0;
  } else if (isETF) {
    // ETF on Groww:
    // Brokerage = MIN(20, MAX(5, Trade Value * 0.001)) (0.1%, min ₹5, max ₹20)
    brokerage = Math.round(Math.min(20, Math.max(5, val * 0.001)) * 100) / 100;
    // STT: 0 on BUY, 0.001% on SELL (rounded off to nearest rupee)
    stt = type === 'SELL' ? Math.round(val * 0.001) : 0;
    // Exchange: NSE 0.00307% (includes IPFT) / BSE 0.00375%
    exchangeCharges = Math.round(val * (isBSE ? 0.0000375 : 0.0000307) * 100) / 100;
    // SEBI: 0.0001% (₹10 / crore)
    sebi = Math.round(val * 0.000001 * 100) / 100;
    // Stamp duty: 0.015% on BUY only
    stampDuty = type === 'BUY' ? Math.round(val * 0.00015 * 100) / 100 : 0;
    // DP Charges on SELL
    dpCharges = type === 'SELL' ? standardGrowwDP : 0;
    cdslCharges = type === 'SELL' ? standardCdslDP : 0;
    // GST: 18% on taxable services (Brokerage + Exchange + SEBI + Groww DP + CDSL DP)
    const taxableBase = brokerage + exchangeCharges + sebi + dpCharges + cdslCharges;
    gst = type === 'SELL' ? Math.round(taxableBase * 0.18) : Math.round(taxableBase * 0.18 * 100) / 100;
    other = 0;
  } else {
    // Equity Delivery on Groww:
    // Brokerage = MIN(20, MAX(5, Trade Value * 0.001)) (0.1%, min ₹5, max ₹20)
    brokerage = Math.round(Math.min(20, Math.max(5, val * 0.001)) * 100) / 100;
    // STT: 0.1% rounded off to the nearest rupee per CBDT / statutory rules
    stt = Math.round(val * 0.001);
    // Exchange: NSE 0.00307% (includes IPFT) / BSE 0.00375%
    exchangeCharges = Math.round(val * (isBSE ? 0.0000375 : 0.0000307) * 100) / 100;
    // SEBI: 0.0001% (₹10 / crore)
    sebi = Math.round(val * 0.000001 * 100) / 100;
    // Stamp duty: 0.015% on BUY only
    stampDuty = type === 'BUY' ? Math.round(val * 0.00015 * 100) / 100 : 0;
    // DP Charges on SELL
    dpCharges = type === 'SELL' ? standardGrowwDP : 0;
    cdslCharges = type === 'SELL' ? standardCdslDP : 0;
    // GST: 18% on taxable services (Brokerage + Exchange + SEBI + Groww DP + CDSL DP)
    const taxableBase = brokerage + exchangeCharges + sebi + dpCharges + cdslCharges;
    gst = type === 'SELL' ? Math.round(taxableBase * 0.18) : Math.round(taxableBase * 0.18 * 100) / 100;
    other = 0;
  }

  const platformCharges = Math.round((brokerage + dpCharges) * 100) / 100;
  const governmentCharges = Math.round((stt + exchangeCharges + sebi + stampDuty + cdslCharges + gst + other) * 100) / 100;
  const totalCharges = Math.round((platformCharges + governmentCharges) * 100) / 100;

  return {
    brokerageCharges: brokerage,
    growwDpCharges: dpCharges,
    dpCharges: dpCharges,
    cdslCharges: cdslCharges,
    exchangeCharges,
    sttCharges: stt,
    sebiCharges: sebi,
    stampDutyCharges: stampDuty,
    gstCharges: gst,
    otherCharges: other,
    platformCharges,
    governmentCharges,
    totalCharges
  };
}

export function resolveKnownFolioAndMode({
  owner = 'Myself',
  platform = '',
  isin = '',
  security = '',
  transactions = []
}) {
  if (!transactions || !transactions.length) {
    const p = String(platform || '').toLowerCase();
    const mode = p.includes('groww') || p.includes('zerodha') ? 'DEMAT' : p.includes('etmoney') ? 'NON_DEMAT' : 'DEMAT';
    return { folio: '', holdingMode: mode, isResolved: false };
  }

  const isTargetExternal = owner === 'External' || owner === 'EXTERNAL' || owner === 'Father' || owner === 'FATHER_EXTERNAL';
  const targetOwnerTag = isTargetExternal ? 'EXTERNAL' : 'PERSONAL';
  const targetPlatform = String(platform || '').trim().toLowerCase();
  const targetISIN = String(isin || '').trim().toUpperCase();
  const targetSec = String(security || '').trim().toLowerCase();

  const extractTagValue = (str = '', key = '') => {
    if (!str) return '';
    const regex = new RegExp(`(?:^|[|,]\\s*)${key}:\\s*([^|,]+)`, 'i');
    const match = String(str).match(regex);
    return match ? match[1].trim() : '';
  };

  for (const t of transactions) {
    const tags = t.Tags || t.tags || '';
    const desc = t.Description || t.description || '';
    const note = t.Note || t.note || '';

    let rawOwn = (
      t.OwnershipTag ||
      t.ownership_tag ||
      extractTagValue(tags, 'Ownership') ||
      extractTagValue(desc, 'Ownership') ||
      ''
    ).toUpperCase().trim();

    let own = 'PERSONAL';
    if (rawOwn === 'EXTERNAL' || rawOwn === 'FATHER_EXTERNAL' || rawOwn === 'EXTERNAL_FATHER') {
      own = 'EXTERNAL';
    } else if (rawOwn === 'PERSONAL') {
      own = 'PERSONAL';
    } else {
      const combined = `${note} ${desc}`.toLowerCase();
      if (combined.includes('father') || combined.includes('external')) own = 'EXTERNAL';
      else own = 'PERSONAL';
    }

    if (own !== targetOwnerTag) continue;

    const tSub = String(t.SubAccount || t.sub_account || t.Brokerage || t.brokerage || t.ToSubAccount || t.to_sub_account || t.FromSubAccount || t.from_sub_account || '').trim().toLowerCase();
    if (targetPlatform && tSub && tSub !== targetPlatform) continue;

    const tISIN = String(t.SecurityISIN || t.security_isin || t.ISIN || t.isin || extractTagValue(tags, 'ISIN') || extractTagValue(desc, 'ISIN') || '').trim().toUpperCase();
    const tSec = String(t.SecuritySymbol || t.security_symbol || note || desc || '').trim().toLowerCase();

    const isinMatch = Boolean(targetISIN && tISIN && targetISIN === tISIN);
    const secMatch = Boolean(targetSec && (tSec.includes(targetSec) || targetSec.includes(tSec)));

    if (isinMatch || secMatch) {
      let folio = String(t.FolioNumber || t.folio_number || extractTagValue(tags, 'Folio') || extractTagValue(desc, 'Folio') || '').trim();
      if (!folio && desc.includes('Folio=')) {
        const m = desc.match(/Folio=([^|\r\n]+)/i);
        if (m) folio = m[1].trim();
      }

      let mode = String(t.HoldingMode || t.holding_mode || extractTagValue(tags, 'Mode') || extractTagValue(desc, 'Mode') || '').trim().toUpperCase();
      if (!mode) {
        const combinedDesc = `${desc} ${note}`.toUpperCase();
        if (combinedDesc.includes('DEMAT') && !combinedDesc.includes('NON DEMAT') && !combinedDesc.includes('NON-DEMAT')) mode = 'DEMAT';
        else if (combinedDesc.includes('NON-DEMAT') || combinedDesc.includes('NON DEMAT')) mode = 'NON_DEMAT';
      }

      if (folio || mode) {
        return {
          folio,
          holdingMode: mode || (targetPlatform.includes('groww') || targetPlatform.includes('zerodha') ? 'DEMAT' : 'NON_DEMAT'),
          isResolved: Boolean(folio)
        };
      }
    }
  }

  // Fallback defaults based on platform convention if nothing explicit found
  if (targetPlatform.includes('groww') || targetPlatform.includes('zerodha')) {
    return { folio: '', holdingMode: 'DEMAT', isResolved: false };
  } else if (targetPlatform.includes('etmoney')) {
    return { folio: '', holdingMode: 'NON_DEMAT', isResolved: false };
  }

  return { folio: '', holdingMode: 'DEMAT', isResolved: false };
}

/**
 * Safe Historical Charge Reconciliation
 * Scans transactions and returns an array of updated charge records where
 * a linked investment charge was routed to an investment asset account (e.g. Liquid Mutual Funds)
 * instead of the parent transaction's deterministic funding bank account (e.g. Canara).
 *
 * Rules:
 * - Does NOT mutate parent records.
 * - Does NOT create synthetic transactions.
 * - Does NOT change amounts, IDs, dates, trade values, cost basis, or realized PnL.
 * - Only updates charge.Account and charge.FromAccount when parent funding account is deterministic.
 */
export function reconcileHistoricalCharges(transactions = [], accounts = []) {
  if (!transactions || transactions.length === 0) return { updatedCharges: [], count: 0 };

  const uniqueAccounts = accounts && accounts.length > 0 ? accounts : [];
  const updatedCharges = [];

  for (const t of transactions) {
    const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
    const isCharge = invType === 'CHARGE' || t.Category === 'Investment Charges' || (t.Tags && String(t.Tags).includes('|CHARGE'));
    if (!isCharge) continue;

    const chargeId = t._id || t.id || t.ID;

    // Discover parent transaction
    let parent = null;
    let linkedParentId = null;

    if (t.split_group_id && t.split_group_id.startsWith('inv_charge_')) {
      linkedParentId = t.split_group_id.replace('inv_charge_', '');
    }
    if (!linkedParentId && t.Tags) {
      const m = String(t.Tags).match(/#inv_charge:([^\s,|]+)/);
      if (m) linkedParentId = m[1];
    }

    if (linkedParentId) {
      parent = transactions.find(tx => (tx._id || tx.id || tx.ID) === linkedParentId);
    }

    if (!parent) {
      // Fallback matching by Date, SubAccount/Brokerage, and timestamps
      const parentCandidates = transactions.filter(tx => {
        if ((tx._id || tx.id || tx.ID) === chargeId) return false;
        const txInvType = (tx.InvestmentTransactionType || tx.investment_transaction_type || '').toUpperCase();
        if (txInvType !== 'BUY' && txInvType !== 'SELL') return false;
        if (tx.Date !== t.Date) return false;
        const txSub = (tx.SubAccount || tx.sub_account || tx.Brokerage || '').trim().toLowerCase();
        const cSub = (t.SubAccount || t.sub_account || t.Subcategory || t.Brokerage || '').trim().toLowerCase();
        if (txSub && cSub && txSub !== cSub) return false;
        return true;
      });

      if (parentCandidates.length === 1) {
        parent = parentCandidates[0];
      }
    }

    if (!parent) continue; // Standalone or ambiguous charge -> preserve as-is

    const res = resolveInvestmentAccounts(parent, uniqueAccounts);
    const parentInvAcct = res.investmentAccount || parent.InvestmentAccount || parent.Category || parent.ToAccount || '';
    const parentFundAcct = res.bankAccount || (parent.InvestmentTransactionType === 'BUY' ? (parent.Account || parent.FromAccount) : (parent.Category || parent.ToAccount)) || '';
    const isFundedFromBank = Boolean(parentFundAcct && parentFundAcct.toLowerCase() !== parentInvAcct.toLowerCase());

    const expectedChargeAcct = isFundedFromBank ? parentFundAcct : (parentInvAcct || 'Share Market');
    const currentChargeAcct = t.Account || t.FromAccount || '';
    const currentFromAcct = t.FromAccount || t.Account || '';

    if (expectedChargeAcct && (currentChargeAcct !== expectedChargeAcct || currentFromAcct !== expectedChargeAcct)) {
      // Only modify Account and FromAccount
      updatedCharges.push({
        ...t,
        Account: expectedChargeAcct,
        FromAccount: expectedChargeAcct,
        FromSubAccount: isFundedFromBank ? '' : (t.FromSubAccount || t.SubAccount || ''),
      });
    }
  }

  return {
    updatedCharges,
    count: updatedCharges.length
  };
}
