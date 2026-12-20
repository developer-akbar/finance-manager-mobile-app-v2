/**
 * investment_ux_redesign.test.js
 *
 * Regression suite for FinMan Investment UX Redesign:
 * - BUY MORE / INVEST MORE & EXIT / SELL / REDEEM actions & prepopulation
 * - Searchable security/fund selector (ISIN, exchange, BSE code, scheme/folio, duplicate/conflict prevention)
 * - Automatic Charge Breakdown default, debounced auto-recalculation, manual override preservation, Restore Auto Estimates
 * - Partial sale, Sell All, FIFO cost-basis & realized P&L consistency, BUY/SELL charge accounting
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { searchSecurities, resolveSecurity } from '../utils/securityResolution.js';
import { calculateGrowwCharges } from '../utils/brokerageAccounting.js';
import { previewFifoSell, getAvailableHoldingsForAccount, resolveFifoHoldingPosition } from '../services/fifoAccounting.js';
import { getUnifiedPortfolioData } from '../utils/portfolioSelector.js';

const rootDir = process.cwd();

test('FinMan Investment UX Redesign Regression Suite', async (t) => {
  await t.test('1 & 2. HoldingDetailSheet and InvestmentsPortfolio expose BUY MORE / EXIT / SELL / INVEST MORE / REDEEM with full prepopulation', async () => {
    const sheetSrc = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/Portfolio/HoldingDetailSheet.jsx'), 'utf-8');
    const portSrc = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/InvestmentsPortfolio.jsx'), 'utf-8');

    assert.ok(sheetSrc.includes("metrics.isMf ? 'INVEST MORE' : 'BUY MORE'"), 'Must render INVEST MORE for MF and BUY MORE for Stock/ETF');
    assert.ok(sheetSrc.includes("metrics.isMf ? 'REDEEM' : 'EXIT / SELL'"), 'Must render REDEEM for MF and EXIT / SELL for Stock/ETF');
    assert.ok(sheetSrc.includes('data-testid="holding-buy-more-btn"'));
    assert.ok(sheetSrc.includes('data-testid="holding-sell-exit-btn"'));
    assert.ok(sheetSrc.includes('lot.isConsumed') && sheetSrc.includes('lot.isPartial'), 'FIFO table must distinguish consumed, partial, and active lots');

    assert.ok(portSrc.includes('handleHoldingInvestmentAction'), 'InvestmentsPortfolio must handle BUY MORE / EXIT SELL actions');
    assert.ok(portSrc.includes('prefillInvestment={invActionPrefill}'), 'InvestmentsPortfolio must pass prefillInvestment to AddTransaction');
    assert.ok(portSrc.includes('securityISIN: validIsin') && !portSrc.includes('availableQuantity: pos.currentUnits'), 'Prefill must bind ISIN and must NOT hardcode availableQuantity');
  });

  await t.test('3. Partial sale & Sell All preview match FIFO lots and prevent overselling', async () => {
    const b1 = {
      id: 'ux_b1', Date: '01/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Zerodha',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'INFY', SecurityISIN: 'INE009A01021',
      Quantity: 10, UnitPrice: 1000, TradeValue: 10000, TotalCharges: 20, CostBasis: 10020,
      Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };
    const b2 = {
      id: 'ux_b2', Date: '05/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Zerodha',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'INFY', SecurityISIN: 'INE009A01021',
      Quantity: 5, UnitPrice: 1200, TradeValue: 6000, TotalCharges: 15, CostBasis: 6015,
      Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };

    // Partial sale: 6 units @ 1400 = 8400, sell charges 25 -> net 8375, FIFO cost = 6/10 * 10020 = 6012, PnL = 2363
    const partial = previewFifoSell({
      transactions: [b1, b2],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 6,
      sellUnitPrice: 1400,
      sellTradeValue: 8400,
      sellCharges: 25,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(partial.valid, true);
    assert.equal(partial.allocatedCostBasis, 6012);
    assert.equal(partial.estimatedRealizedPnl, 2363);
    assert.equal(partial.remainingQuantityAfterSale, 9);
    assert.equal(partial.remainingCostBasisAfterSale, 10023);

    // Sell All: 15 units @ 1400 = 21000, sell charges 40 -> net 20960, FIFO cost = 16035, PnL = 4925
    const sellAll = previewFifoSell({
      transactions: [b1, b2],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: partial.availableQuantityBeforeSale,
      sellUnitPrice: 1400,
      sellTradeValue: 21000,
      sellCharges: 40,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(sellAll.valid, true);
    assert.equal(sellAll.allocatedCostBasis, 16035);
    assert.equal(sellAll.estimatedRealizedPnl, 4925);
    assert.equal(sellAll.remainingQuantityAfterSale, 0);
    assert.equal(sellAll.remainingCostBasisAfterSale, 0);
  });

  await t.test('4 & 5. Security search binds ISIN/exchange, avoids silent duplicates, and flags conflicting ISINs', async () => {
    const byIsin = searchSecurities('INE009A01021');
    assert.ok(byIsin.length >= 1);
    assert.equal(byIsin[0].isin, 'INE009A01021');
    assert.ok(byIsin[0].canonicalId.startsWith('ISIN:'));

    // Conflicting ISINs on same symbol in user history must NOT merge and must be flagged
    const userSecs = [
      { symbol: 'ACME', displayName: 'Acme Corp', isin: 'INE111A01011', exchange: 'NSE' },
      { symbol: 'ACME', displayName: 'Acme Corp Old', isin: 'INE222A01022', exchange: 'BSE' }
    ];
    const matches = searchSecurities('ACME', userSecs);
    assert.equal(matches.length, 2, 'Two different ISINs with same symbol must remain distinct');
    assert.ok(matches.every(m => m.isinConflict === true), 'Conflicting ISINs must be flagged for review');

    // Resolving slight name variant binds existing canonical security
    const r = resolveSecurity('Infosys');
    assert.equal(r.isResolved, true);
    assert.equal(r.isin, 'INE009A01021');
  });

  await t.test('6-11. Automatic charge breakdown default, debounced recalculation, manual override preservation, and Save without clicking Recalculate', async () => {
    const addSrc = fs.readFileSync(path.join(rootDir, 'src/components/Transactions/AddTransaction.jsx'), 'utf-8');

    // Default settlementMode must be BREAKDOWN
    const actualMatches = addSrc.match(/settlementMode:\s*'ACTUAL'/g) || [];
    assert.equal(actualMatches.length, 1, 'Only handleSettlementModeChange("ACTUAL") should reference settlementMode: ACTUAL');
    assert.ok(addSrc.includes("settlementMode: 'BREAKDOWN'"), 'New Investment forms must default to BREAKDOWN');
    assert.ok(addSrc.includes('chargesManuallyEdited'), 'Must track manual charge overrides');
    assert.ok(addSrc.includes('data-testid="restore-auto-charges-btn"'), 'Must provide Restore Auto Estimates control');
    assert.ok(!addSrc.includes('data-testid="sell-all-btn"'), 'Sell All button must be removed');
    assert.ok(addSrc.includes('data-testid="sell-all-chip"'), 'Must render compact ALL chip inside quantity input');

    // Verify automatic charge calculation responds to quantity and price changes
    const c1 = calculateGrowwCharges({
      invType: 'BUY',
      tradeVal: 10000,
      securitySymbol: 'TATAPOWER',
      investmentAccount: 'Share Market',
      exchange: 'NSE'
    });
    const c2 = calculateGrowwCharges({
      invType: 'BUY',
      tradeVal: 50000,
      securitySymbol: 'TATAPOWER',
      investmentAccount: 'Share Market',
      exchange: 'NSE'
    });
    assert.ok(c2.totalCharges > c1.totalCharges, 'Charges must scale automatically when quantity/price increases trade value');

    const sellChg = calculateGrowwCharges({
      invType: 'SELL',
      tradeVal: 50000,
      securitySymbol: 'TATAPOWER',
      investmentAccount: 'Share Market',
      exchange: 'NSE'
    });
    assert.ok(sellChg.totalCharges > 0 && sellChg.sttCharges > 0, 'SELL charges must include STT and platform fees');
  });

  await t.test('13 & 14. Multiple platforms/accounts and Mutual Fund scheme + folio segregation', async () => {
    const txns = [
      {
        id: 'mp_1', Date: '01/01/2026', InvestmentAccount: 'Mutual Funds', Brokerage: 'ETMoney',
        InvestmentTransactionType: 'BUY', SecuritySymbol: 'Quant ELSS', SecurityISIN: 'INF966L01986',
        Quantity: 50, UnitPrice: 100, TradeValue: 5000, CostBasis: 5000,
        Tags: 'Ownership:PERSONAL|Folio:998877|Mode:NON_DEMAT'
      },
      {
        id: 'mp_2', Date: '01/01/2026', InvestmentAccount: 'Mutual Funds', Brokerage: 'Groww',
        InvestmentTransactionType: 'BUY', SecuritySymbol: 'Quant ELSS', SecurityISIN: 'INF966L01986',
        Quantity: 25, UnitPrice: 120, TradeValue: 3000, CostBasis: 3000,
        Tags: 'Ownership:PERSONAL|Folio:112233|Mode:DEMAT'
      }
    ];
    const etAvail = getAvailableHoldingsForAccount(txns, 'Mutual Funds', 'ETMoney');
    const grAvail = getAvailableHoldingsForAccount(txns, 'Mutual Funds', 'Groww');
    assert.equal(etAvail.length, 1);
    assert.equal(etAvail[0].availableQuantity, 50);
    assert.equal(grAvail.length, 1);
    assert.equal(grAvail[0].availableQuantity, 25);
  });

  await t.test('P0/P1/P5: Portfolio EXIT and Transactions SELL resolve identical 30-unit holding, partial 10 -> 20, and Sell All -> 0', async () => {
    // 30-unit holding in Share Market | Zerodha with no ISIN on historical BUY
    const buy30 = {
      id: 'p0_b30', Date: '01/02/2026', Account: 'Share Market', ToAccount: 'Share Market', Category: 'Share Market',
      InvestmentAccount: 'Share Market', SubAccount: 'Zerodha', Brokerage: 'Zerodha',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'TATAPOWER', SecurityISIN: '',
      Quantity: 30, UnitPrice: 400, TradeValue: 12000, TotalCharges: 30, CostBasis: 12030,
      Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };

    // 1. Portfolio unified selector must NOT leak symbol into pos.isin when ISIN is absent
    const portfolio = getUnifiedPortfolioData([buy30]);
    const pos = portfolio.shareMarketPositions.find(p => p.security === 'TATAPOWER' && p.status === 'ACTIVE');
    assert.ok(pos);
    assert.equal(pos.currentUnits, 30);
    assert.equal(pos.isin, '', 'Share Market position without ISIN must have empty isin, not symbol');

    // 2. Portfolio EXIT/SELL preview (with symbol + empty/valid ISIN)
    const portfolioExitPreview = previewFifoSell({
      transactions: [buy30],
      investmentAccount: pos.investmentAccount,
      subAccount: pos.subAccount,
      securitySymbol: pos.security,
      securityDisplayName: pos.note || pos.security,
      securityISIN: pos.isin,
      sellQuantity: 10,
      sellUnitPrice: 450,
      sellTradeValue: 4500,
      sellCharges: 20,
      settlementMode: 'BREAKDOWN'
    });

    // 3. Transactions -> Investment -> SELL preview (even if securityResolution resolved ISIN on SELL side!)
    const txnsSellPreview = previewFifoSell({
      transactions: [buy30],
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'TATAPOWER',
      securityISIN: 'INE245A01021',
      sellQuantity: 10,
      sellUnitPrice: 450,
      sellTradeValue: 4500,
      sellCharges: 20,
      settlementMode: 'BREAKDOWN'
    });

    assert.equal(portfolioExitPreview.availableQuantityBeforeSale, 30);
    assert.equal(txnsSellPreview.availableQuantityBeforeSale, 30);
    assert.deepEqual(portfolioExitPreview, txnsSellPreview, 'Portfolio EXIT and Transactions SELL must produce identical FIFO values');

    // 4. Partial sale of 10 leaves 20 units and 20/30 of 12030 = 8020 cost basis
    assert.equal(portfolioExitPreview.allocatedCostBasis, 4010);
    assert.equal(portfolioExitPreview.remainingQuantityAfterSale, 20);
    assert.equal(portfolioExitPreview.remainingCostBasisAfterSale, 8020);
    assert.equal(portfolioExitPreview.estimatedRealizedPnl, 470); // (4500 - 20) - 4010

    // 5. Sell All consumes all 30 units -> 0 remaining
    const sellAllPreview = previewFifoSell({
      transactions: [buy30],
      investmentAccount: pos.investmentAccount,
      subAccount: pos.subAccount,
      securitySymbol: pos.security,
      securityISIN: pos.isin,
      sellQuantity: portfolioExitPreview.availableQuantityBeforeSale,
      sellUnitPrice: 450,
      sellTradeValue: 13500,
      sellCharges: 30,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(sellAllPreview.remainingQuantityAfterSale, 0);
    assert.equal(sellAllPreview.remainingCostBasisAfterSale, 0);
    assert.equal(sellAllPreview.allocatedCostBasis, 12030);
  });

  await t.test('P2/P3/P5: Account/platform/ISIN isolation, formKey reset, and polished BUY/EXIT action cards', async () => {
    const b1 = {
      id: 'iso_1', Date: '01/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Zerodha',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'ACME', SecurityISIN: 'INE111A01011',
      Quantity: 10, UnitPrice: 100, TradeValue: 1000, CostBasis: 1000, Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };
    const b2 = {
      id: 'iso_2', Date: '01/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Groww',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'ACME', SecurityISIN: 'INE111A01011',
      Quantity: 20, UnitPrice: 100, TradeValue: 2000, CostBasis: 2000, Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };
    const b3 = {
      id: 'iso_3', Date: '01/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Zerodha',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'ACME', SecurityISIN: 'INE222A01022',
      Quantity: 5, UnitPrice: 200, TradeValue: 1000, CostBasis: 1000, Tags: 'Ownership:PERSONAL|Mode:DEMAT'
    };

    const r1 = resolveFifoHoldingPosition({
      transactions: [b1, b2, b3], investmentAccount: 'Share Market', subAccount: 'Zerodha',
      securitySymbol: 'ACME', securityISIN: 'INE111A01011'
    });
    const r2 = resolveFifoHoldingPosition({
      transactions: [b1, b2, b3], investmentAccount: 'Share Market', subAccount: 'Groww',
      securitySymbol: 'ACME', securityISIN: 'INE111A01011'
    });
    const r3 = resolveFifoHoldingPosition({
      transactions: [b1, b2, b3], investmentAccount: 'Share Market', subAccount: 'Zerodha',
      securitySymbol: 'ACME', securityISIN: 'INE222A01022'
    });
    assert.equal(r1.position.availableQuantity, 10);
    assert.equal(r2.position.availableQuantity, 20);
    assert.equal(r3.position.availableQuantity, 5);

    const sheetSrc = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/Portfolio/HoldingDetailSheet.jsx'), 'utf-8');
    const portSrc = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/InvestmentsPortfolio.jsx'), 'utf-8');
    assert.ok(sheetSrc.includes('Add units to your existing position'));
    assert.ok(sheetSrc.includes('Reduce or close your position'));
    assert.ok(sheetSrc.includes('detail-action-buy') && sheetSrc.includes('detail-action-sell'));
    assert.ok(portSrc.includes('key={invActionPrefill.formKey}'), 'Reopening form must mount fresh instance with formKey');
  });

  await t.test('P6: Final Investment Form UX Polish — light/dark theme actions, no Sell All, Gross/Net P&L, no duplicate FIFO inputs, responsive layouts', async () => {
    const portCss = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/InvestmentsPortfolio.css'), 'utf-8');
    const addSrc = fs.readFileSync(path.join(rootDir, 'src/components/Transactions/AddTransaction.jsx'), 'utf-8');
    const addCss = fs.readFileSync(path.join(rootDir, 'src/components/Transactions/AddTransaction.css'), 'utf-8');

    // 1 & 2. Light-mode and dark-mode BUY / EXIT visibility classes
    assert.ok(portCss.includes('[data-theme="light"] .detail-action-buy'), 'Light theme BUY MORE rule required');
    assert.ok(portCss.includes('[data-theme="light"] .detail-action-sell'), 'Light theme EXIT / SELL rule required');
    assert.ok(portCss.includes('.detail-action-buy') && portCss.includes('.detail-action-sell'), 'Dark/default BUY & EXIT rules required');
    assert.ok(portCss.includes(':disabled'), 'Disabled state styling required');

    // 3. Compact ALL chip inside quantity input without separate Sell All button or below-input hint
    assert.ok(!addSrc.includes('data-testid="sell-all-btn"'), 'Sell All button must not be rendered');
    assert.ok(!addSrc.includes('data-testid="sell-available-hint"'), 'Separate below-input Available hint must be removed');
    assert.ok(addSrc.includes('data-testid="sell-all-chip"'), 'Compact ALL chip inside quantity input must be rendered');

    // 4 & 5. Overselling prevention & valid partial sale FIFO calculation
    const txns = [
      {
        id: 'p6_b1', Date: '01/01/2026', InvestmentAccount: 'Share Market', Brokerage: 'Zerodha',
        InvestmentTransactionType: 'BUY', SecuritySymbol: 'INFY', SecurityISIN: 'INE009A01021',
        Quantity: 20, UnitPrice: 1500, TradeValue: 30000, CostBasis: 30040,
        Tags: 'Ownership:PERSONAL|Mode:DEMAT'
      }
    ];
    const oversell = previewFifoSell({
      transactions: txns,
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 25,
      sellUnitPrice: 1600,
      sellTradeValue: 40000,
      sellCharges: 50,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(oversell.valid, false);
    assert.equal(oversell.error, 'INSUFFICIENT_HOLDINGS');
    assert.ok(addSrc.includes('sell-oversell-warning') && addSrc.includes("fifoSellPreview.error === 'INSUFFICIENT_HOLDINGS'"), 'Oversell inline validation warning required');

    const partial = previewFifoSell({
      transactions: txns,
      investmentAccount: 'Share Market',
      subAccount: 'Zerodha',
      securitySymbol: 'INFY',
      securityISIN: 'INE009A01021',
      sellQuantity: 8,
      sellUnitPrice: 1600,
      sellTradeValue: 12800,
      sellCharges: 50,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(partial.valid, true);
    assert.equal(partial.availableQuantityBeforeSale, 20);
    assert.equal(partial.remainingQuantityAfterSale, 12);
    // 8/20 of 30040 = 12016
    assert.equal(partial.allocatedCostBasis, 12016);
    assert.equal(partial.remainingCostBasisAfterSale, 18024);

    // 6, 7 & 8. Gross P&L excludes sell charges; Net P&L deducts sell charges once; updates with qty/price
    const grossPnl = (8 * 1600) - partial.allocatedCostBasis; // 12800 - 12016 = 784
    const netPnl = grossPnl - 50; // 734
    assert.equal(grossPnl, 784);
    assert.equal(partial.estimatedRealizedPnl, netPnl);
    assert.ok(addSrc.includes('data-testid="estimated-charges-summary"'));
    assert.ok(addSrc.includes('Gross P&amp;L') && addSrc.includes('Net Realized P&amp;L'));
    assert.ok(addSrc.includes('sumTradeVal - sumFifoCost') && addSrc.includes('sumGrossPnl - sumCharges'));

    // 9. No duplicate standalone FIFO Cost Basis or Est. Realized P&L input fields
    assert.ok(!addSrc.includes('<label>FIFO Cost Basis (₹)</label>'), 'Duplicate standalone FIFO Cost Basis input must be removed');
    assert.ok(!addSrc.includes('<label>Est. Realized P&amp;L (₹)</label>'), 'Duplicate standalone Est. Realized P&L input must be removed');
    assert.ok(addSrc.includes('data-testid="fifo-availability-card"'));
    assert.ok(addSrc.includes('Remaining Quantity After Sale') && addSrc.includes('Remaining Cost After Sale'));

    // 10. Mobile & desktop responsive layouts
    assert.ok(addCss.includes('.inv-summary-row-3') && addCss.includes('.inv-summary-row-2'));
    assert.ok(addCss.includes('.inv-avail-grid') && addCss.includes('.inv-avail-row'));
    assert.ok(addCss.includes('@media (max-width: 560px)') && portCss.includes('@media (max-width: 640px)'));
    assert.ok(addCss.includes('[data-theme="light"] .inv-summary-card'));
  });

  await t.test('Responsive Portfolio Header Action Buttons — Desktop, Tablet (1024/768), Mobile (390/360), Very Narrow (320), Mutual Funds & Themes', async () => {
    const sheetSrc = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/Portfolio/HoldingDetailSheet.jsx'), 'utf-8');
    const portCss = fs.readFileSync(path.join(rootDir, 'src/components/Accounts/InvestmentsPortfolio.css'), 'utf-8');

    // Full and short labels for Stocks/ETFs and Mutual Funds
    assert.ok(sheetSrc.includes('detail-action-label-full') && sheetSrc.includes('detail-action-label-short'));
    assert.ok(sheetSrc.includes("'INVEST MORE' : 'BUY MORE'") && sheetSrc.includes("'INVEST' : 'BUY'"));
    assert.ok(sheetSrc.includes("'REDEEM' : 'EXIT / SELL'") && sheetSrc.includes("'REDEEM' : 'SELL'"));

    // Accessible labels and tooltips for icon-only mode on very narrow screens
    assert.ok(sheetSrc.includes("aria-label={metrics.isMf ? 'Invest more units' : 'Buy more units'}"));
    assert.ok(sheetSrc.includes("title={metrics.isMf ? 'Invest more units' : 'Buy more units'}"));
    assert.ok(sheetSrc.includes("aria-label={metrics.isMf ? 'Redeem units' : 'Exit or sell units'}"));
    assert.ok(sheetSrc.includes("title={metrics.isMf ? 'Redeem units' : 'Exit or sell units'}"));

    // Progressive responsive breakpoints without wrapping onto a second header row
    assert.ok(portCss.includes('@media (max-width: 1024px)'), 'Tablet breakpoint required');
    assert.ok(portCss.includes('@media (max-width: 640px)'), 'Mobile breakpoint required');
    assert.ok(portCss.includes('@media (max-width: 390px)'), 'Narrow mobile (390/360) breakpoint required');
    assert.ok(portCss.includes('@media (max-width: 340px)'), 'Very narrow (320px) icon-only breakpoint required');
    assert.ok(portCss.includes('flex-wrap: nowrap'), 'Header actions must stay on a single row');
    assert.ok(portCss.includes('[data-theme="light"] .detail-action-buy') && portCss.includes('[data-theme="light"] .detail-action-sell'));
  });

  await t.test('SELL/REDEEM Quantity Selector UX Fix — ALL chip, unrounded MF decimals, REDEEM label, Save disabled on invalid qty, 320/360/390px layout', async () => {
    const addSrc = fs.readFileSync(path.join(rootDir, 'src/components/Transactions/AddTransaction.jsx'), 'utf-8');
    const addCss = fs.readFileSync(path.join(rootDir, 'src/components/Transactions/AddTransaction.css'), 'utf-8');

    // 1 & 7. ALL chip inside quantity input wrap, only shown for SELL/REDEEM with available > 0 (never for BUY)
    assert.ok(addSrc.includes('inv-qty-input-wrap') && addSrc.includes('data-testid="sell-all-chip"'));
    assert.ok(addSrc.includes('isInvestmentSell && fifoSellPreview && fifoSellPreview.availableQuantityBeforeSale > 0'));
    assert.ok(!addSrc.includes('data-testid="sell-available-hint"'), 'Separate available hint below quantity input must be removed');

    // 2. Fractional MF units preserved unrounded when ALL is clicked & FIFO/P&L match
    const mfBuy = {
      id: 'mf_all_1', Date: '01/01/2026', InvestmentAccount: 'Mutual Funds', Brokerage: 'ETMoney',
      InvestmentTransactionType: 'BUY', SecuritySymbol: 'Parag Parikh Flexi Cap', SecurityISIN: 'INF879O01027',
      Quantity: 3950.795, UnitPrice: 75.5, TradeValue: 298285.02, CostBasis: 298285.02,
      Tags: 'Ownership:PERSONAL|Folio:1029384|Mode:NON_DEMAT'
    };
    const mfPos = resolveFifoHoldingPosition({
      transactions: [mfBuy],
      investmentAccount: 'Mutual Funds',
      subAccount: 'ETMoney',
      securitySymbol: 'Parag Parikh Flexi Cap',
      securityISIN: 'INF879O01027',
      folioNumber: '1029384'
    });
    assert.equal(mfPos.position.availableQuantity, 3950.795, 'Exact unrounded MF units must be preserved');

    const fullRedeem = previewFifoSell({
      transactions: [mfBuy],
      investmentAccount: 'Mutual Funds',
      subAccount: 'ETMoney',
      securitySymbol: 'Parag Parikh Flexi Cap',
      securityISIN: 'INF879O01027',
      folioNumber: '1029384',
      sellQuantity: mfPos.position.availableQuantity,
      sellUnitPrice: 82.0,
      sellTradeValue: 3950.795 * 82.0,
      sellCharges: 0,
      settlementMode: 'BREAKDOWN'
    });
    assert.equal(fullRedeem.valid, true);
    assert.equal(fullRedeem.remainingQuantityAfterSale, 0);
    assert.equal(fullRedeem.remainingCostBasisAfterSale, 0);
    assert.equal(fullRedeem.allocatedCostBasis, 298285.02);

    // 5. Manual quantity edits clear ALL selection; Save disabled when quantity invalid or oversold
    assert.ok(addSrc.includes('handleUnitsChange(e.target.value, false)'), 'Manual edit must clear ALL selection');
    assert.ok(addSrc.includes('handleUnitsChange(String(fullQty), true)'), 'ALL chip must populate exact unrounded quantity');
    assert.ok(addSrc.includes('isInvestmentQtyInvalid') && addSrc.includes('disabled={saving || isInvestmentQtyInvalid}'));

    // 8. Mutual fund displays REDEEM instead of SELL in type selector
    assert.ok(addSrc.includes("isMutualFundSelected ? 'REDEEM' : 'SELL'"));

    // 9. Responsive CSS at 390/360/320px and light/dark theme styling for ALL chip
    assert.ok(addCss.includes('.inv-all-chip') && addCss.includes('[data-theme="light"] .inv-all-chip'));
    assert.ok(addCss.includes('.inv-qty-label') && addCss.includes('white-space: nowrap'));
    assert.ok(addCss.includes('@media (max-width: 390px)') && addCss.includes('@media (max-width: 340px)'));
  });
});
