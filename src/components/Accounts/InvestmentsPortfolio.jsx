import React, { useState, useEffect, useMemo } from 'react';
import { useApp } from '../../contexts/AppContext.jsx';
import { usePortfolio } from '../../hooks/usePortfolio.js';
import { defaultValuationProvider } from '../../utils/valuationProvider.js';
import BackButton from '../Common/BackButton.jsx';

import PortfolioSummary from './Portfolio/PortfolioSummary.jsx';
import PortfolioBreakdown from './Portfolio/PortfolioBreakdown.jsx';
import PortfolioAnalyticsOverview from './Portfolio/PortfolioAnalyticsOverview.jsx';
import PortfolioAllocation from './Portfolio/PortfolioAllocation.jsx';
import PortfolioPerformance from './Portfolio/PortfolioPerformance.jsx';
import HoldingsTable from './Portfolio/HoldingsTable.jsx';
import HoldingDetailSheet from './Portfolio/HoldingDetailSheet.jsx';
import RedeemedInvestments from './Portfolio/RedeemedInvestments.jsx';
import PortfolioDataIssues from './Portfolio/PortfolioDataIssues.jsx';
import InvestmentActivity from './Portfolio/InvestmentActivity.jsx';
import InvestmentPlansModal from '../Investments/InvestmentPlansModal.jsx';
import AddTransaction from '../Transactions/AddTransaction.jsx';

import './InvestmentsPortfolio.css';

export default function InvestmentsPortfolio({ onBack, backInterceptRef }) {
  const { state } = useApp();
  const { transactions = [], settings = {} } = state;

  // View & Filter state
  const [activeTab, setActiveTab] = useState('holdings'); // 'holdings' | 'allocation' | 'redeemed' | 'activity' | 'issues'
  const [scopeFilter, setScopeFilter] = useState('personal'); // 'personal' | 'all' | 'father'
  const [platformFilter, setPlatformFilter] = useState('all'); // 'all' | subaccount name
  const [accountFilter, setAccountFilter] = useState('all'); // 'all' | account name
  const [selectedPosition, setSelectedPosition] = useState(null);
  const [oneDayDisplayMode, setOneDayDisplayMode] = useState('unit'); // 'unit' | 'position'
  const [showPlansModal, setShowPlansModal] = useState(false);
  const [invActionPrefill, setInvActionPrefill] = useState(null);

  const handleHoldingInvestmentAction = (actionType, pos, activeValuation = null) => {
    if (!pos) return;
    const isMf = String(pos.investmentAccount || '').toLowerCase().includes('mutual') || String(pos.isin || '').toUpperCase().startsWith('INF');
    const secName = pos.note || pos.security || '';
    const sym = pos.security || secName;
    const rawIsin = String(pos.isin || '').trim().toUpperCase();
    const validIsin = /^[A-Z]{2}[A-Z0-9]{10}$/.test(rawIsin) ? rawIsin : '';
    const currentPrice = activeValuation && typeof activeValuation.nav === 'number' && activeValuation.nav > 0
      ? String(activeValuation.nav)
      : (pos.averageCostPerUnit > 0 ? String(Math.round(pos.averageCostPerUnit * 100) / 100) : '');

    setInvActionPrefill({
      formKey: `${actionType}_${pos.positionKey || sym}_${Date.now()}`,
      investmentTransactionType: actionType,
      investmentAccount: pos.investmentAccount || '',
      subAccount: pos.subAccount || '',
      securitySymbol: sym,
      securityDisplayName: secName,
      securityISIN: validIsin,
      owner: (pos.ownershipTag === 'EXTERNAL') ? 'External' : 'Myself',
      folio: pos.folioNumber && pos.folioNumber !== 'DEMAT' ? pos.folioNumber : '',
      holdingMode: pos.holdingMode || (isMf ? 'NON_DEMAT' : 'DEMAT'),
      unitPrice: currentPrice,
      note: secName || sym
    });
  };
  const [planToLog, setPlanToLog] = useState(null);

  const toggleOneDayDisplayMode = (e) => {
    if (e && typeof e.stopPropagation === 'function') {
      e.stopPropagation();
    }
    setOneDayDisplayMode(prev => (prev === 'unit' ? 'position' : 'unit'));
  };

  // Intercept back button: close position detail if open, else trigger onBack
  useEffect(() => {
    if (!backInterceptRef) return;
    if (selectedPosition) {
      backInterceptRef.current = () => {
        setSelectedPosition(null);
      };
    } else {
      backInterceptRef.current = onBack;
    }
    return () => {
      if (backInterceptRef) backInterceptRef.current = null;
    };
  }, [selectedPosition, onBack, backInterceptRef]);

  // Stable filter options object
  const portfolioFilters = useMemo(() => ({
    scopeFilter,
    platformFilter,
    accountFilter,
    valuationProvider: defaultValuationProvider
  }), [scopeFilter, platformFilter, accountFilter]);

  // Derived Portfolio Data via Custom Hook
  const {
    displayedPositions,
    activeHoldings,
    redeemedHoldings,
    dataIssues,
    availablePlatforms,
    availableAccounts,
    summaryMetrics,
    tradeStats,
    isFetchingValuations,
    lastValuedAt,
    refreshValuations,
    valuationVersion
  } = usePortfolio(transactions, settings, portfolioFilters);

  // Cascading Filter Handlers
  const handleScopeChange = (newScope) => {
    setScopeFilter(newScope);
    setAccountFilter('all');
    setPlatformFilter('all');
  };

  const handleAccountChange = (newAccount) => {
    setAccountFilter(newAccount);
    setPlatformFilter('all');
  };

  const isFilterActive = scopeFilter !== 'personal' || accountFilter !== 'all' || platformFilter !== 'all';

  const handleClearFilters = () => {
    setScopeFilter('personal');
    setAccountFilter('all');
    setPlatformFilter('all');
  };

  // If position detail is selected, render full-page Investment Details view
  if (selectedPosition) {
    return (
      <>
        <HoldingDetailSheet
          position={selectedPosition}
          valuationProvider={defaultValuationProvider}
          valuationVersion={valuationVersion}
          oneDayDisplayMode={oneDayDisplayMode}
          onToggleOneDayDisplayMode={toggleOneDayDisplayMode}
          onClose={() => setSelectedPosition(null)}
          onInvestmentAction={handleHoldingInvestmentAction}
        />
        {invActionPrefill && (
          <AddTransaction
            key={invActionPrefill.formKey}
            prefillType="Investment"
            prefillAccount={invActionPrefill.investmentAccount}
            prefillSubAccount={invActionPrefill.subAccount}
            prefillNote={invActionPrefill.note}
            prefillInvestment={invActionPrefill}
            onClose={() => setInvActionPrefill(null)}
            onSaveAndContinue={() => {}}
          />
        )}
      </>
    );
  }

  return (
    <div className="investments-portfolio-screen">

      {/* Portfolio Top Bar */}
      <div className="portfolio-top-bar">
        <BackButton onClick={onBack} label="Back to Accounts" className="portfolio-back-btn" />
        <div className="portfolio-top-titles">
          <h2 className="portfolio-main-title">Investment Portfolio</h2>
          <div className="portfolio-main-subtitle">Mutual Funds, Share Market & ETFs</div>
        </div>
        <div className="portfolio-header-actions">
          <button
            className="portfolio-refresh-btn"
            onClick={() => setShowPlansModal(true)}
            title="Manage recurring SIP and investment plans"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="13" height="13">
              <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
            </svg>
            <span>Plans</span>
          </button>
          <button 
            className="portfolio-refresh-btn"
            onClick={() => refreshValuations(true)}
            disabled={isFetchingValuations}
            title="Refresh live market & NAV prices"
          >
            <svg 
              className={isFetchingValuations ? 'spinning' : ''} 
              viewBox="0 0 24 24" 
              fill="none" 
              stroke="currentColor" 
              strokeWidth="2.5" 
              width="13" 
              height="13"
            >
              <path d="M23 4v6h-6M1 20v-6h6" />
              <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" />
            </svg>
            <span>{isFetchingValuations ? 'Refreshing...' : 'Prices'}</span>
          </button>
          <div
            className={`portfolio-valuation-badge ${
              summaryMetrics.isFullyValued ? 'available' : summaryMetrics.hasPartialValuation ? 'partial' : 'cost-basis'
            }`}
            title="Valuation Abstraction Boundary"
          >
            <span className="valuation-status-dot" />
            <span>
              {summaryMetrics.isFullyValued ? 'Available' : summaryMetrics.hasPartialValuation ? 'Partial' : 'Cost Basis'}
            </span>
          </div>
        </div>
      </div>

      {/* Filter Bar — Cascading Order: Scope -> Account -> Platform */}
      <div className="portfolio-compact-filter-bar">
        <div className="portfolio-filter-group-wrap">
          {/* 1. Scope Filter */}
          <div className="compact-filter-item">
            <label className="compact-filter-lbl">Scope</label>
            <div className="compact-select-wrapper">
              <select 
                className="compact-filter-select"
                value={scopeFilter}
                onChange={e => handleScopeChange(e.target.value)}
              >
                <option value="personal">My Portfolio</option>
                <option value="father">External Holdings</option>
                <option value="all">All Holdings</option>
              </select>
              <span className="compact-select-arrow">▼</span>
            </div>
          </div>

          {/* 2. Account Filter */}
          <div className="compact-filter-item account-item">
            <label className="compact-filter-lbl">Account</label>
            <div className="compact-select-wrapper">
              <select 
                className="compact-filter-select"
                value={accountFilter}
                onChange={e => handleAccountChange(e.target.value)}
              >
                <option value="all">All Accounts</option>
                {availableAccounts.map(a => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
              <span className="compact-select-arrow">▼</span>
            </div>
          </div>

          {/* 3. Platform Filter */}
          <div className="compact-filter-item">
            <label className="compact-filter-lbl">Platform</label>
            <div className="compact-select-wrapper">
              <select 
                className="compact-filter-select"
                value={platformFilter}
                onChange={e => setPlatformFilter(e.target.value)}
              >
                <option value="all">All Platforms</option>
                {availablePlatforms.map(p => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <span className="compact-select-arrow">▼</span>
            </div>
          </div>
        </div>

        {/* Clear Filters Action */}
        {isFilterActive && (
          <button 
            className="compact-clear-filters-btn"
            onClick={handleClearFilters}
            title="Reset filters to default"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="12" height="12">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
            <span>Reset</span>
          </button>
        )}
      </div>

      {/* Scrollable Dashboard Body */}
      <div className="portfolio-scrollable-content">
        {/* KPI Hero Summary Cards */}
        <PortfolioSummary
          activeCostBasis={summaryMetrics.activeCostBasis}
          activeUnits={summaryMetrics.activeUnits}
          totalRealizedPnl={summaryMetrics.totalRealizedPnl}
          totalValuedAmount={summaryMetrics.totalValuedAmount}
          valuedCostBasis={summaryMetrics.valuedCostBasis}
          valuedUnrealizedPnl={summaryMetrics.valuedUnrealizedPnl}
          valuedReturnPercent={summaryMetrics.valuedReturnPercent}
          totalUnrealizedPnl={summaryMetrics.totalUnrealizedPnl}
          unrealizedReturnPercent={summaryMetrics.unrealizedReturnPercent}
          portfolioXirr={summaryMetrics.portfolioXirr}
          total1DChange={summaryMetrics.total1DChange}
          portfolio1DPct={summaryMetrics.portfolio1DPct}
          valid1DCount={summaryMetrics.valid1DCount}
          hasMfIn1D={summaryMetrics.hasMfIn1D}
          hasEquityIn1D={summaryMetrics.hasEquityIn1D}
          isFullyValued={summaryMetrics.isFullyValued}
          hasPartialValuation={summaryMetrics.hasPartialValuation}
          valuedCount={summaryMetrics.valuedCount}
          totalActiveCount={summaryMetrics.totalActiveCount}
          isFetchingValuations={isFetchingValuations}
          brokerageCash={summaryMetrics.brokerageCash}
          totalFinancialAssets={summaryMetrics.totalFinancialAssets}
          activeHoldingsCount={summaryMetrics.activeHoldingsCount}
          redeemedCount={summaryMetrics.redeemedCount}
          dataIssuesCount={summaryMetrics.dataIssuesCount}
          platformCount={summaryMetrics.platformCount}
          onOpenDataIssues={() => setActiveTab('issues')}
        />

        {/* Portfolio Breakdown Summary */}
        <PortfolioBreakdown 
          positions={displayedPositions}
          valuationProvider={defaultValuationProvider}
          valuationVersion={valuationVersion}
          summaryMetrics={summaryMetrics}
        />

        {/* View Navigation Tabs */}
        <div className="portfolio-nav-tabs">
          <button 
            className={`portfolio-nav-tab ${activeTab === 'holdings' ? 'active' : ''}`}
            onClick={() => setActiveTab('holdings')}
          >
            <span>Active Positions</span>
            <span className="nav-tab-counter">{activeHoldings.length}</span>
          </button>
          <button 
            className={`portfolio-nav-tab ${activeTab === 'analytics' ? 'active' : ''}`}
            onClick={() => setActiveTab('analytics')}
          >
            <span>Analytics</span>
          </button>
          <button 
            className={`portfolio-nav-tab ${activeTab === 'allocation' ? 'active' : ''}`}
            onClick={() => setActiveTab('allocation')}
          >
            <span>Allocation</span>
          </button>
          <button 
            className={`portfolio-nav-tab ${activeTab === 'performance' ? 'active' : ''}`}
            onClick={() => setActiveTab('performance')}
          >
            <span>Performance</span>
          </button>
          <button 
            className={`portfolio-nav-tab ${activeTab === 'redeemed' ? 'active' : ''}`}
            onClick={() => setActiveTab('redeemed')}
          >
            <span>Redeemed</span>
            <span className="nav-tab-counter">{redeemedHoldings.length}</span>
          </button>
          <button 
            className={`portfolio-nav-tab ${activeTab === 'activity' ? 'active' : ''}`}
            onClick={() => setActiveTab('activity')}
          >
            <span>Activity</span>
          </button>
          {dataIssues.length > 0 && (
            <button 
              className={`portfolio-nav-tab warning ${activeTab === 'issues' ? 'active' : ''}`}
              onClick={() => setActiveTab('issues')}
            >
              <span>Data Issues</span>
              <span className="nav-tab-counter">{dataIssues.length}</span>
            </button>
          )}
        </div>

        {/* Tab Content Display */}
        {activeTab === 'holdings' && (
          <>
            <HoldingsTable 
              positions={displayedPositions}
              valuationProvider={defaultValuationProvider}
              valuationVersion={valuationVersion}
              oneDayDisplayMode={oneDayDisplayMode}
              onToggleOneDayDisplayMode={toggleOneDayDisplayMode}
              onSelectPosition={pos => setSelectedPosition(pos)}
            />
            <div style={{ height: 16 }} />
            <PortfolioAnalyticsOverview 
              positions={displayedPositions}
              valuationProvider={defaultValuationProvider}
              valuationVersion={valuationVersion}
              summaryMetrics={summaryMetrics}
              onSelectPosition={pos => setSelectedPosition(pos)}
            />
            <div style={{ height: 16 }} />
            <PortfolioPerformance 
              positions={displayedPositions}
              summaryMetrics={summaryMetrics}
            />
          </>
        )}

        {activeTab === 'analytics' && (
          <PortfolioAnalyticsOverview 
            positions={displayedPositions}
            valuationProvider={defaultValuationProvider}
            valuationVersion={valuationVersion}
            summaryMetrics={summaryMetrics}
            onSelectPosition={pos => setSelectedPosition(pos)}
          />
        )}

        {activeTab === 'allocation' && (
          <PortfolioAllocation 
            positions={displayedPositions}
            valuationProvider={defaultValuationProvider}
            valuationVersion={valuationVersion}
          />
        )}

        {activeTab === 'performance' && (
          <PortfolioPerformance 
            positions={displayedPositions}
            summaryMetrics={summaryMetrics}
          />
        )}

        {activeTab === 'redeemed' && (
          <RedeemedInvestments 
            positions={displayedPositions}
            onSelectPosition={pos => setSelectedPosition(pos)}
          />
        )}

        {activeTab === 'activity' && (
          <InvestmentActivity 
            transactions={transactions}
            scopeFilter={scopeFilter}
            accountFilter={accountFilter}
            platformFilter={platformFilter}
            onSelectTxn={txn => {}}
          />
        )}

        {activeTab === 'issues' && (
          <PortfolioDataIssues 
            positions={displayedPositions}
            onSelectPosition={pos => setSelectedPosition(pos)}
          />
        )}

        <div style={{ height: 40 }} />
      </div>

      {/* Investment Plans Management Modal */}
      {showPlansModal && (
        <InvestmentPlansModal
          isOpen={showPlansModal}
          onClose={() => setShowPlansModal(false)}
          onLogPlan={(plan) => {
            setShowPlansModal(false);
            setPlanToLog(plan);
          }}
        />
      )}

      {/* Log Transaction from Plan */}
      {planToLog && (
        <AddTransaction
          planTransaction={planToLog}
          onClose={() => setPlanToLog(null)}
          onSaveAndContinue={() => setPlanToLog(null)}
          backInterceptRef={backInterceptRef}
        />
      )}
    </div>
  );
}

