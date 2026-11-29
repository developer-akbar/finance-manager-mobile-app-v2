# FinMan — Business Rules, Formulas & Financial Invariants

This specification documents the exact calculations, accounting semantics, and data-integrity constraints verified in FinMan's implementation so any developer or coding agent can reproduce identical financial outputs.

---

## 1. Ledger Merging & Financial Transaction Counting

1. **Dual-Ledger Merge (`getTransactions` in [`src/database/transactions.js`](../src/database/transactions.js))**:
   - Reads rows from both `transactions` and `investment_transactions`.
   - Merges and deduplicates strictly by primary key `id` (`Map` / Set deduplication).
   - Companion brokerage charge transactions (prefix `inv_charge_`) created on equity trades are linked via transaction metadata and excluded from standard lifestyle expense reporting so investment fees never distort household burn rates.
2. **Deduplicated Financial Count (`getFinancialTransactionCounts`)**:
   - Reports regular, investment, and deduplicated total counts consistently across Cloud Sync manifests, Connected Devices cards, and verification assertions.

---

## 2. Account Balances & Transfer Semantics

- **Account Balance Calculation**:
  - Regular `Income` adds `+amount` to `Account` / `FromAccount`.
  - Regular `Expense` subtracts `-amount` from `Account` / `FromAccount`.
  - `Transfer` subtracts `-amount` from `FromAccount` and adds `+amount` to `ToAccount` (self-transfer where `FromAccount === ToAccount` nets to 0).
  - In **Account Drill-Down (`AccountDetail.jsx`)**, transfer rows are presented relative to the inspected account: incoming transfers show as inflows (`+`) and outgoing transfers show as outflows (`-`), with chronological **Running Balance (`Balance ₹X`)** displayed on transactions up to the newest entry of the period.
- **Asset vs. Liability Presentation**:
  - Credit card accounts store `is_asset = 0` (`acct_type = 'credit_card'`).
  - Drilled-down Credit Card Balance Charts transform negative liability debt magnitudes to positive plotted Y-values (starting Y-axis domain at `0`, titled *Outstanding Balance*) strictly for visual presentation without modifying underlying accounting balances.

---

## 3. Credit Card Billing Cycle, Payable vs. Outstanding & Due Alerts

Implemented in [`src/components/Accounts/Accounts.jsx`](../src/components/Accounts/Accounts.jsx) (`ccCycleForDate`, `ccBalances`, `ccNextDueDate`, `ccDaysUntilDue`):

1. **Billing Cycle Window (`ccCycleForDate(billingDay, refDate)`)**:
   - Determines `[currStart, currEnd]` relative to `billing_day` (e.g., if `billing_day = 20`, a reference date before the 20th sits in `[prevMonth-20, currMonth-19]`).
2. **Payable vs. Unbilled Breakdown (`ccBalances`)**:
   - Outflows (expenses / outgoing transfers from card) dated **before `currStart`** accumulate into `grossPayable` (statement balance due).
   - Outflows dated **on or after `currStart`** accumulate into `grossOutstanding` (unbilled current cycle).
   - Payments/credits (transfers *into* the credit card or income refunds to the card) reduce **`balancePayable` first**; any overpayment spills over to reduce current-cycle `outstanding`.
3. **Due Date & Alert Trigger (`ccNextDueDate`, `ccDaysUntilDue`)**:
   - Computed from statement close date + `payment_due_days`.
   - When `daysUntilDue <= 7` and `balancePayable > 0` (and not dismissed/marked paid for that cycle), Dashboard and Accounts surface a due/overdue payment alert banner and card dot indicator.

---

## 4. Credit Card Fee Waiver Rules Engine

Implemented in [`src/utils/feeWaiverEngine.js`](../src/utils/feeWaiverEngine.js):

- **Supported Card Fee Structures**:
  - `LIFETIME_FREE`: Exempt from annual waiver spend tracking.
  - `FIXED_FEE`: Fixed annual fee without spend-based waiver.
  - `THRESHOLD_WAIVER`: Tracks cumulative qualifying spend against a configured `waiverThreshold` target.
- **Tracking Cycle Periods**:
  - `ANNIVERSARY` (card anniversary month/day), `CALENDAR_YEAR` (Jan 1 – Dec 31), `FINANCIAL_YEAR` (Apr 1 – Mar 31), or `CUSTOM`.
- **Eligible Spend Formula**:
  $$\text{netEligibleSpend} = \max\big(0,\ \text{eligiblePurchaseTotal} + \text{eligibleTransferTotal} - \text{eligibleRefundTotal}\big)$$
- **Transaction Classification & Override Rules**:
  - **Hard Exclusions (Cannot be manually overridden into spend)**:
    - `EXCLUDED_BILL_PAYMENT`: Credit card bill payments (`ToAccount === card`).
    - `EXCLUDED_REVERSAL`: Reversals/voided charges.
    - `EXCLUDED_NON_CARD`: Transactions not touching the target card account.
  - **Rule/Category Exclusions (Eligible for manual override in `cc_fee_waiver_overrides`)**: Transfers into card, interest charges, late/annual fees, cash advances, cashback/rewards credits, and ambiguous credits.

---

## 5. EMI Amortization & Fee Math

Implemented in [`src/utils/emiCalculator.js`](../src/utils/emiCalculator.js):

Given principal $P > 0$, annual interest rate $R\%$, tenure $n \in [1, 600]$ months:

1. **Monthly Interest Rate**: $r = \frac{R}{100 \times 12}$
2. **Base Monthly EMI**:
   - If $r = 0$: $\text{baseEmi} = \frac{P}{n}$
   - If $r > 0$:
     $$\text{baseEmi} = \frac{P \cdot r \cdot (1 + r)^n}{(1 + r)^n - 1}$$
3. **GST & Upfront Processing Charges**:
   - When `gstOnInterest` is enabled, **18% GST** is applied on each month's interest component (`monthlyGst = interest * 0.18`).
   - Processing fee defaults to `₹299` (configurable flat or percentage) plus **18% GST** (`processingFeeGst`), recorded as an upfront day-0 cost.
4. **Penny-Rounding Convergence Invariant**:
   - Every intermediate month rounds to 2 decimals. On the **final installment ($k = n$)**, principal payment equals remaining opening balance exactly (`principalPaid = openingBalance`) so final `closingBalance === 0.00` with zero leftover rounding drift.

---

## 6. Repeat & Instalment Rules

Implemented in [`src/database/recurring.js`](../src/database/recurring.js), [`src/contexts/AppContext.jsx`](../src/contexts/AppContext.jsx), and [`src/components/Transactions/AddTransaction.jsx`](../src/components/Transactions/AddTransaction.jsx):

- **Instalment Series (`rule_type = 'instalment'`, Expense only)**:
  - **Schedule Modes**:
    - `on_date`: Same calendar day each month.
    - `start_of_month`: Remaining days of starting month followed by 1st of subsequent months.
  - **Proportional Split & Rounding**: Total amount is split proportionally by active days per bucket; any integer/decimal remainder is absorbed by the **final instalment (`N/N`)** so the sum equals `total_amount` identically.
  - **Sibling Edit Propagation**: Editing non-amount fields (Note, Category, Subcategory, Account, Description, Tags) on one instalment propagates to all sibling transactions sharing the `recurring_rule_id`, preserving individual `(x/n)` part suffixes. Editing Amount updates only that part and adjusts the rule total by the delta.
- **Repeat Rules (`rule_type = 'repeat'`, Expense/Income/Transfer)**:
  - Supports `daily`, `weekly`, `fortnightly`, `monthly`, `3months`, `6months`, `annually` in `on_date` or `start_of_month` schedule modes.
  - Evaluated on app launch/focus (`processDueRepeat`) for due dates `<= today`, advancing `next_date` cleanly without duplicate generation. Pausing stops generation; cancelling stops future generation while retaining historical rows.

---

## 7. Investment Accounting, CAS Import & Portfolio Math

Implemented in `brokerageAccounting.js`, `mutualFundPositionEngine.js`, `casAdapter.js`, `brokerageAdapters.js`, `portfolioAggregation.js`, and `valuationProvider.js`:

1. **Add-Form 2-of-3 Derivation**:
   - On `Investment` BUY/SELL entry, entering any 2 of (`Quantity`, `Unit Price`, `Amount`) computes the 3rd automatically.
   - Separated transaction fees (`brokerage`, `stt`, `stamp_duty`, `exchange`, `gst`, `sebi`, `dp`, `cdsl`, `other`) persist both itemized columns and an optional `inv_charge_` linked charge entry without inflating asset cost basis or lifestyle spending.
2. **FIFO Lot Matching & Realized P&L (`brokerageAdapters.js` / `brokerageAccounting.js`)**:
   - Sells consume earliest open Buy lots FIFO (`queues[symbol]`).
   - $\text{realizedPnl} = \text{sellProceeds} - \sum (\text{matchedQty} \times \text{lotBuyPrice})$
   - Insufficient open lots mark partial cost basis conservatively and preserve exact ledger consistency.
3. **CAS Mutual Fund Zero Cash-Impact Rule (`casAdapter.js`)**:
   - Imported CAMS/KFintech CAS PDF rows set `cash_impact = 0` so importing historical MF holdings/SIPs never drains or corrupts historical bank balances tracked separately.
   - Routes ELSS / Tax Saver schemes to `Mutual Funds Tax Saver` and other schemes to `Liquid Mutual Funds` (overridable), resolving platforms via `Manual > Platform Override > DB Folio History > CAS Advisor Code (e.g., INZ000208032 = Groww) > Investor Profile`.
4. **Live Pricing & Portfolio XIRR (`usePortfolio.js` / `portfolioAggregation.js`)**:
   - Uses latest fetched AMFI NAV / Yahoo Finance LTP when available; marks stale/missing quotes transparently without fabricating synthetic prices.
   - Portfolio XIRR solves annualized internal rate of return across dated external cashflows and ending market value.

---

## 8. Stock Inventory FIFO Consumption & Lending Debt

Implemented in `inventory.js`, `stockPhysicalQuantity.js`, `stockInventoryNormalization.js`, `stockActivityHistory.js`, and `stockLendingDebt.js`:

1. **Purchase Flow**: Creates a Transfer (`Payment Account -> Stock`) + batch record in `inventory`. Tracks gross order discount savings (`with <gross>` header syntax or standalone promotional cashback).
2. **Consumption & FIFO Batch Rollover**:
   - When consuming quantity $Q$ greater than the clicked batch's remaining stock, FinMan consumes the clicked batch down to `0` and rolls the remainder over oldest-first (FIFO) across active batches sharing the same **canonical product name** (`getCanonicalProductName`).
   - Appends `#stock_ref_<itemId>:<qty>` tags to the generated `Stock -> Expense` or `Lend` transaction.
   - **Cross-Product Reference Guard (`41d71fc`)**: Prevents consuming or restoring batches across mismatched product names even if legacy ref tags exist.
3. **Transaction Deletion Restoration (`deleteTransaction`)**:
   - Deleting a `#stock_ref_` transaction parses each `<itemId>:<qty>` pair and restores exact deducted quantities back into their originating batches.
4. **Physical Stock Lending Debt (`stockLendingDebt.js`)**:
   - Strictly separates physical stock loans (`FromAccount === 'Stock'` to `Lend`, `#stock` / `#lent`) from ordinary Cash/Bank loans (`isCashLoanTransaction`).
   - Links physical returns (`Lend -> Stock`) or debt settlements via `#stock_debt_ref_<loanTxnId>[:<amount>]`.

---

## 9. Debt Tracker, Income Milestones & Import Integrity

- **FIFO Counterparty Debt Tracker (`debtTrackerUtils.js`)**:
  - Filters strictly on `Lend` / `Borrow` account or category and extracts valid person names via directional prefixes (`to `, `from `, `lend to `, `borrow from `, etc.) while rejecting non-person clearing/location tokens (`share market`, `adjustment`, `trip`, etc.).
  - Matches repayments FIFO or explicitly via `#debt_ref_<txnId>` / `#stock_debt_ref_<txnId>`.
- **Group Debt Simplifier (`debtSimplifier.js`)**: Computes net balances per trip participant and runs greedy min-cash-flow settlement pairing (`largest creditor <-> largest debtor`).
- **Income Milestones (`milestones.js`)**: Single chronological pass summing positive `income` transactions against 9 milestones (`₹1,000` up to `₹1,00,00,00,000` / ₹100 Cr).
- **Canonical Entity Serialization (`canonicalEntity.js`)**:
  - Version `1` RFC 8785 deterministic canonical JSON + SHA-256 checksums (`computeCanonicalSha256`).
  - NFC Unicode normalization, monetary values rounded to **2 decimal places**, quantity fields to **6 decimal places**, and ephemeral/default UI fields stripped so SQLite and IndexedDB compute identical checksums.
- **CSV/XLS Import Date Guard (`xlsParser.js`, `csvParser.js`)**:
  - Preserves Money Manager HTML-as-XLS `dd/mm/yyyy HH:MM:SS` text via SheetJS `cell.w` before falling back to UTC Excel serial conversion, preventing US `MM/DD/YYYY` month/day swaps on days `1..12`.
  - Distinguishes intra-file repeated dividends/corporate actions from already-imported database duplicates (`getRowStableKey`).
