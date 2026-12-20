import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { v4 as uuid } from 'uuid';
import { useApp } from '../../contexts/AppContext.jsx';
import { inputToStorage, toInputDate, toInputTime, nowTimeStr, formatINR, cleanNumericInput, isSystemTag, getUserFacingTags, normalizeSuggestionQuery } from '../../utils/format.js';
import { handleSuggestionKeyDown } from '../../utils/keyboardNav.js';
import { resolveInvestmentAccounts, calculateGrowwCharges, resolveKnownFolioAndMode } from '../../utils/brokerageAccounting.js';
import { getAvailableHoldingsForAccount, previewFifoSell } from '../../services/fifoAccounting.js';
import { resolveSecurity, searchSecurities, cleanSecurityToNote } from '../../utils/securityResolution.js';
import { convertTransactionToInstalment } from '../../database/transactions.js';
import './AddTransaction.css';
import { AccountsManager, CategoriesManager } from '../Settings/Settings.jsx';
import {
  buildInstalmentSchedule, computeNextRepeatDate,
  buildInstalmentNote, stripInstalmentSuffix, parseInstalmentInfo, getInstalmentSeriesStats,
} from '../../database/recurring.js';
import { parseBankSMS } from '../../utils/smsParser.js';
import ReceiptViewer from '../Common/ReceiptViewer.jsx';
import InvestmentPlanPickerModal from '../Investments/InvestmentPlanPickerModal.jsx';

const TYPES = [
  { id: 'Expense', label: 'Expense', cls: 'expense' },
  { id: 'Income', label: 'Income', cls: 'income' },
  { id: 'Transfer-Out', label: 'Transfer', cls: 'transfer' },
  { id: 'Investment', label: 'Investment', cls: 'investment' },
];

const todayVal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ── ReorderOverlay — shows AccountsManager or CategoriesManager inline ────
function ReorderOverlay({ screen, onClose }) {
  if (!screen) return null;
  // Use fullscreen-modal class so safe-area top/bottom padding applies correctly
  // and the sub-screen layout matches what AccountsManager/CategoriesManager expect
  return (
    <div className="fullscreen-modal" style={{ zIndex: 300, overflowY: 'auto', paddingLeft: 0, paddingRight: 0 }}>
      {screen === 'accounts' && <AccountsManager onBack={onClose} />}
      {screen === 'categories' && <CategoriesManager onBack={onClose} />}
    </div>
  );
}


// ── RecurringSheet — Instalment / Repeat picker ────────────────────────────
const REPEAT_OPTIONS = [
  { id: 'daily', label: 'Daily', icon: '📅' },
  { id: 'weekly', label: 'Weekly', icon: '🗓' },
  { id: 'fortnightly', label: 'Every 2 weeks', icon: '🗓' },
  { id: 'monthly', label: 'Monthly', icon: '📆' },
  { id: '3months', label: 'Every 3 months', icon: '📆' },
  { id: '6months', label: 'Every 6 months', icon: '📆' },
  { id: 'annually', label: 'Annually', icon: '🎯' },
];

function RecurringSheet({ onClose, onSave, isExpense, startDate }) {
  const [mode, setMode] = React.useState(null);           // null | 'instalment' | 'repeat'
  const [scheduleMode, setSchedule] = React.useState('on_date'); // default: on the day
  const [days, setDays] = React.useState('');             // instalment days
  const [months, setMonths] = React.useState('');             // instalment months (alt input)
  const [inputMode, setInputMode] = React.useState('months');       // 'months' | 'days'
  const [repeatFreq, setRepeatFreq] = React.useState('monthly');
  const [step, setStep] = React.useState(1);              // 1=type, 2=details, 3=schedule
  const [error, setError] = React.useState('');

  const handleInstSave = () => {
    const totalDays = inputMode === 'months'
      ? Math.round(parseFloat(months || 0) * 30)
      : parseInt(days || 0);
    if (!totalDays || (inputMode === 'months' && parseFloat(months || 0) < 2) || (inputMode === 'days' && totalDays < 31)) {
      setError('Instalment must have at least 2 months (or 31+ days)');
      return;
    }
    setError('');
    onSave({ type: 'instalment', totalDays, scheduleMode });
    onClose();
  };

  const handleRepeatSave = () => {
    onSave({ type: 'repeat', frequency: repeatFreq, scheduleMode });
    onClose();
  };

  return (
    <>
      <div className="fullscreen-overlay" onClick={onClose} style={{ zIndex: 210 }} />
      <div className="bottom-sheet" style={{ paddingBottom: 'calc(var(--safe-bottom) + 16px)', zIndex: 9999 }}>
        <div className="sheet-handle" />

        {step === 1 && (
          <>
            <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: 4 }}>Recurring</div>
            <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', marginBottom: 16 }}>
              Set up recurring or instalment payments
            </div>
            {/* Instalment — only for Expense */}
            {isExpense && (
              <div className="recur-option-row" onClick={() => { setMode('instalment'); setStep(2); }}>
                <div className="recur-option-icon">📋</div>
                <div className="recur-option-body">
                  <div className="recur-option-title">Instalment</div>
                  <div className="recur-option-sub">Split total amount over days/months</div>
                </div>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="14" height="14" style={{ opacity: 0.4 }}><path d="M9 18l6-6-6-6" /></svg>
              </div>
            )}
            <div className="recur-option-row" onClick={() => { setMode('repeat'); setStep(2); }}>
              <div className="recur-option-icon">🔁</div>
              <div className="recur-option-body">
                <div className="recur-option-title">Repeat</div>
                <div className="recur-option-sub">Create same transaction on a schedule</div>
              </div>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="14" height="14" style={{ opacity: 0.4 }}><path d="M9 18l6-6-6-6" /></svg>
            </div>
            <button className="btn btn-ghost btn-full" style={{ marginTop: 12 }} onMouseDown={onClose}>Cancel</button>
          </>
        )}

        {step === 2 && mode === 'instalment' && (
          <>
            <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: 2 }}>📋 Instalment</div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 14 }}>
              Amount will be split proportionally across instalments
            </div>
            {/* Months / Days toggle */}
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <button className={`btn btn-sm ${inputMode === 'months' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setInputMode('months')}>Months</button>
              <button className={`btn btn-sm ${inputMode === 'days' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setInputMode('days')}>Days</button>
            </div>
            <div className="form-group" style={{ marginBottom: 14 }}>
              <label className="form-label">{inputMode === 'months' ? 'Number of Months' : 'Number of Days'}</label>
              <input
                ref={el => { if (el) setTimeout(() => el.focus(), 150); }}
                className="form-input" type="tel" inputMode="numeric" pattern="[0-9]*"
                placeholder={inputMode === 'months' ? 'e.g. 3' : 'e.g. 84'}
                value={inputMode === 'months' ? months : days}
                onFocus={e => e.target.select()}
                onChange={e => inputMode === 'months' ? setMonths(e.target.value) : setDays(e.target.value)}
              />
            </div>
            {error && (
              <div style={{ color: 'var(--expense)', fontSize: '0.74rem', marginBottom: 10, fontWeight: 600 }}>
                {error}
              </div>
            )}
            <button className="btn btn-primary btn-full" style={{ marginBottom: 8 }}
              onClick={() => {
                const totalDays = inputMode === 'months'
                  ? Math.round(parseFloat(months || 0) * 30)
                  : parseInt(days || 0);
                if (!totalDays || (inputMode === 'months' && parseFloat(months || 0) < 2) || (inputMode === 'days' && totalDays < 31)) {
                  setError('Instalment must have at least 2 months (or 31+ days)');
                  return;
                }
                setError('');
                setStep(3);
              }}>Next →</button>
            <button className="btn btn-ghost btn-full" onClick={() => { setError(''); setStep(1); }}>← Back</button>
          </>
        )}

        {step === 2 && mode === 'repeat' && (
          <>
            <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: 14 }}>🔁 Repeat frequency</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }}>
              {REPEAT_OPTIONS.map(opt => (
                <div key={opt.id}
                  onClick={() => setRepeatFreq(opt.id)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 10,
                    background: repeatFreq === opt.id ? 'rgba(0,229,160,0.10)' : 'var(--bg-card2)',
                    border: `1.5px solid ${repeatFreq === opt.id ? 'var(--accent)' : 'var(--border)'}`,
                    cursor: 'pointer'
                  }}>
                  <span style={{ fontSize: '1.1rem' }}>{opt.icon}</span>
                  <span style={{ flex: 1, fontSize: '0.85rem', fontWeight: 600, color: repeatFreq === opt.id ? 'var(--accent)' : 'var(--text-primary)' }}>{opt.label}</span>
                  {repeatFreq === opt.id && <span style={{ color: 'var(--accent)', fontWeight: 700 }}>✓</span>}
                </div>
              ))}
            </div>
            <button className="btn btn-primary btn-full" style={{ marginBottom: 8 }}
              onClick={() => setStep(3)}>Next →</button>
            <button className="btn btn-ghost btn-full" onClick={() => setStep(1)}>← Back</button>
          </>
        )}

        {step === 3 && (
          <>
            <div style={{ fontWeight: 800, fontSize: '0.95rem', marginBottom: 2 }}>
              {mode === 'instalment' ? '📋 Instalment — Schedule' : '🔁 Repeat — Schedule'}
            </div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 14 }}>
              How should dates be calculated?
            </div>
            {/* Schedule mode options */}
            {[
              {
                id: 'on_date', label: mode === 'instalment' ? 'On the day' : 'On the date',
                sub: mode === 'instalment'
                  ? `Same date each month (e.g. ${startDate ? startDate.slice(8) : '22'}nd of each month)`
                  : 'Repeats on the same date each period'
              },
              {
                id: 'start_of_month', label: 'Start of month',
                sub: mode === 'instalment'
                  ? 'Remaining days this month, then 1st of each month (good for recharges)'
                  : 'Repeats on the 1st of each period'
              },
            ].map(opt => {
              const isSelected = scheduleMode === opt.id;
              return (
                <div key={opt.id} onClick={() => setSchedule(opt.id)}
                  style={{
                    display: 'flex', alignItems: 'flex-start', gap: 12, padding: '12px', borderRadius: 10, marginBottom: 8,
                    background: isSelected ? 'rgba(0,229,160,0.12)' : 'var(--bg-card2)',
                    border: isSelected ? '2px solid var(--green, #00e5a0)' : '1.5px solid var(--border)',
                    boxShadow: isSelected ? '0 0 0 1px var(--green, #00e5a0)' : 'none',
                    cursor: 'pointer',
                    transition: 'all 0.15s ease'
                  }}>
                  <div style={{
                    width: 22, height: 22, borderRadius: '50%', marginTop: 2, flexShrink: 0,
                    border: isSelected ? '2px solid var(--green, #00e5a0)' : '2px solid var(--text-muted, #64748b)',
                    background: isSelected ? 'var(--bg-card)' : 'transparent',
                    display: 'flex', alignItems: 'center', justifyContent: 'center'
                  }}>
                    {isSelected && (
                      <div style={{ width: 10, height: 10, borderRadius: '50%', background: 'var(--green, #00e5a0)' }} />
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: '0.85rem', fontWeight: 700, color: isSelected ? 'var(--green, #00e5a0)' : 'var(--text-primary)' }}>{opt.label}</div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}>{opt.sub}</div>
                  </div>
                </div>
              );
            })}
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setStep(2)}>← Back</button>
              <button className="btn btn-primary" style={{ flex: 2 }}
                onClick={mode === 'instalment' ? handleInstSave : handleRepeatSave}>
                Save
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}

// ── PickerSheetInline — inline chip grid with recent row ────────────────────────────────
function PickerSheetInline({ label, items, recent, value, onSelect, onClose, exclude = '', onReorder }) {
  const [query, setQuery] = React.useState('');
  const [selectedChipIdx, setSelectedChipIdx] = React.useState(-1);
  const inputRef = React.useRef(null);
  const listRef = React.useRef(null);
  const targetRef = React.useRef(null);

  const scrollToContent = () => {
    const list = listRef.current;
    const target = targetRef.current;
    if (list && target) {
      list.scrollTop = target.offsetTop;
    }
  };

  React.useLayoutEffect(() => {
    scrollToContent();
  }, []);

  React.useEffect(() => {
    scrollToContent();
    const id1 = requestAnimationFrame(scrollToContent);
    const id2 = setTimeout(scrollToContent, 30);
    const id3 = setTimeout(scrollToContent, 80);
    return () => {
      cancelAnimationFrame(id1);
      clearTimeout(id2);
      clearTimeout(id3);
    };
  }, []);

  const q = query.trim().toLowerCase();
  const recentList = (recent || []).filter(i => i !== exclude && (!q || i.toLowerCase().includes(q)));
  const allItems = (items || []).filter(i => i !== exclude && (!q || i.toLowerCase().includes(q)));
  const candidateItems = React.useMemo(() => {
    return Array.from(new Set([...recentList, ...allItems]));
  }, [recentList, allItems]);
  const noResults = candidateItems.length === 0;

  React.useEffect(() => {
    setSelectedChipIdx(-1);
  }, [query]);

  const handleKeyDown = (e) => {
    handleSuggestionKeyDown({
      e,
      suggestions: candidateItems,
      selectedIndex: selectedChipIdx,
      setSelectedIndex: setSelectedChipIdx,
      onSelect: (pick) => {
        onSelect(pick);
        onClose();
      },
      onClose,
      onDefaultEnter: () => {
        if (candidateItems.length > 0) {
          onSelect(candidateItems[0]);
          onClose();
        }
      }
    });
  };

  const Chip = ({ name }) => {
    const isHighlighted = selectedChipIdx >= 0 && candidateItems[selectedChipIdx] === name;
    return (
      <button type="button"
        ref={el => { if (isHighlighted && el) el.scrollIntoView({ block: 'nearest' }); }}
        className={`picker-chip ${value === name ? 'picker-chip-active' : ''} ${isHighlighted ? 'highlighted' : ''}`}
        onMouseDown={e => { e.preventDefault(); onSelect(name); onClose(); }}>
        {name}{value === name && <span className="picker-chip-check"> ✓</span>}
      </button>
    );
  };

  return (
    <div className="picker-sheet-inline">
      <div className="picker-sheet-hdr" style={{ position: 'sticky', top: 0, zIndex: 10 }}>
        <div className="picker-sheet-title">{label}</div>
        {!q && onReorder && (
          <button className="picker-reorder-hint" onMouseDown={e => { e.preventDefault(); onReorder(); onClose(); }}>
            ⠿ Edit
          </button>
        )}
        <button className="picker-sheet-close" onMouseDown={onClose}>✕</button>
      </div>
      <div className="picker-list" ref={listRef} style={{ position: 'relative' }}>
        <div className="picker-search-wrap">
          <span className="picker-search-icon">🔍</span>
          <input ref={inputRef} className="picker-search-input"
            placeholder={`Search ${label.toLowerCase()}…`}
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
            onKeyDown={handleKeyDown}
          />
          {query && <button className="picker-search-clear" onMouseDown={e => { e.preventDefault(); setQuery(''); }}>✕</button>}
        </div>
        {recentList.length > 0 && (
          <>
            <div className="picker-section-label">Recent</div>
            <div ref={targetRef} className="picker-recent-row">{recentList.map(n => <Chip key={n} name={n} />)}</div>
          </>
        )}
        {allItems.length > 0 && (
          <>
            <div ref={recentList.length === 0 ? targetRef : null} className="picker-chip-grid">{allItems.map(n => <Chip key={n} name={n} />)}</div>
          </>
        )}
        {noResults && <div className="picker-empty">No results for "{query}"</div>}
      </div>
    </div>
  );
}

// ── SubcategoryPickerInline — inline chip grid ──────────
function SubcategoryPickerInline({ items, recent, value, onSelect, onClose }) {
  const recentList = (recent || []).filter(i => items.includes(i));
  const allItems = items;

  const Chip = ({ name }) => (
    <button type="button"
      className={`picker-chip ${value === name ? 'picker-chip-active' : ''}`}
      onMouseDown={e => { e.preventDefault(); onSelect(name); onClose(); }}>
      {name}{value === name && <span className="picker-chip-check"> ✓</span>}
    </button>
  );

  return (
    <div className="picker-sheet-inline">
      <div className="picker-sheet-hdr" style={{ position: 'sticky', top: 0, zIndex: 10 }}>
        <div className="picker-sheet-title">Subcategory</div>
        <button className="picker-sheet-close" onMouseDown={onClose}>✕</button>
      </div>
      <div className="picker-list" style={{ paddingBottom: 'calc(max(var(--safe-bottom, 0px), env(safe-area-inset-bottom, 0px), 16px) + 16px)' }}>
        {recentList.length > 0 && (
          <>
            <div className="picker-section-label">Recent</div>
            <div className="picker-recent-row">{recentList.map(n => <Chip key={n} name={n} />)}</div>
          </>
        )}
        <div className="picker-section-label">{recentList.length > 0 ? 'All' : 'Options'}</div>
        <div className="picker-chip-grid">
          <button type="button"
            className={`picker-chip ${!value ? 'picker-chip-active' : ''}`}
            onMouseDown={e => { e.preventDefault(); onSelect(''); onClose(); }}>
            None
          </button>
          {allItems.map(n => <Chip key={n} name={n} />)}
        </div>
      </div>
    </div>
  );
}

function PickerField({ label, value, placeholder, error, items, recent, onSelect, exclude = '', onReorder, onAfterSelect, setPickerState, hideLabel = false, active }, ref) {
  const typeKey = (label || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  React.useImperativeHandle(ref, () => ({
    open: () => {
      setPickerState({
        type: typeKey,
        label,
        value,
        items,
        recent,
        onSelect: (v) => { onSelect(v); if (onAfterSelect) setTimeout(onAfterSelect, 100); },
        exclude,
        onReorder
      });
    }
  }), [label, typeKey, value, items, recent, onSelect, onAfterSelect, exclude, onReorder, setPickerState]);
  return (
    <div className="form-group">
      {!hideLabel && <label className="form-label">{label}</label>}
      <button type="button"
        className={`form-input picker-trigger ${error ? 'err' : ''} ${!value ? 'picker-trigger-empty' : ''}` + (active ? ' focus' : '')}
        onClick={() => {
          setPickerState({
            type: typeKey,
            label,
            value,
            items,
            recent,
            onSelect: (v) => { onSelect(v); if (onAfterSelect) setTimeout(onAfterSelect, 100); },
            exclude,
            onReorder
          });
        }}>
        <span className="picker-trigger-value">{value || placeholder}</span>
      </button>
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}
const PickerFieldFR = React.forwardRef(PickerField);

function SubcatField({ value, items, onChange, onAfterSelect, hideLabel = false }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);
  // Expose open via ref for focus flow
  React.useImperativeHandle(ref, () => ({ open: () => { if (items.length > 0) setOpen(true); } }));

  const handleSelect = (v) => {
    onChange(v);
    if (onAfterSelect) setTimeout(onAfterSelect, 100);
  };

  if (items.length === 0) return (
    <div className="form-group">
      {!hideLabel && <label className="form-label">Subcategory</label>}
      <div className="form-input picker-trigger picker-trigger-empty" style={{ cursor: 'default', opacity: 0.5 }}>
        <span className="picker-trigger-value">None</span>
      </div>
    </div>
  );

  return (
    <div className="form-group">
      {!hideLabel && <label className="form-label">Subcategory</label>}
      <button type="button"
        className={`form-input picker-trigger ${!value ? 'picker-trigger-empty' : ''}`}
        onClick={() => setOpen(true)}>
        <span className="picker-trigger-value">{value || 'None'}</span>
      </button>
      {open && (
        <SubcategoryPicker items={items} value={value}
          onSelect={handleSelect} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
const SubcatFieldFR = React.forwardRef((props, ref) => {
  React.useImperativeHandle(ref, () => ({
    open: () => {
      if (props.items.length > 0) {
        props.setPickerState({
          type: 'subcategory',
          label: 'Subcategory',
          value: props.value,
          items: props.items,
          recent: props.recent || [],
          onSelect: (v) => { props.onChange(v); if (props.onAfterSelect) setTimeout(() => props.onAfterSelect(v), 100); },
          exclude: '',
          onReorder: null
        });
      }
    }
  }), [props.items, props.value, props.onChange, props.onAfterSelect, props.setPickerState, props.recent]);
  // Always mark key='subcategory' so goNextEmpty knows subcat was explicitly touched (even None)
  if (props.items.length === 0) return (
    <div className="form-group">
      <div className={`form-input picker-trigger picker-trigger-empty` + (props.active ? ' focus' : '')} style={{ cursor: 'default', opacity: 0.5 }}>
        <span className="picker-trigger-value">None</span>
      </div>
    </div>
  );
  return (
    <div className="form-group">
      <button type="button"
        className={`form-input picker-trigger ${!props.value ? 'picker-trigger-empty' : ''}` + (props.active ? ' focus' : '')}
        onClick={() => {
          props.setPickerState({
            type: 'subcategory',
            label: 'Subcategory',
            value: props.value,
            items: props.items,
            recent: props.recent || [],
            onSelect: (v) => { props.onChange(v); if (props.onAfterSelect) setTimeout(() => props.onAfterSelect(v), 100); },
            exclude: '',
            onReorder: null
          });
        }}>
        <span className="picker-trigger-value">{props.value || 'None'}</span>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="12" height="12" style={{ flexShrink: 0, opacity: 0.5 }}><path d="M6 9l6 6 6-6" /></svg>
      </button>
    </div>
  );
});

// ── Main AddTransaction ────────────────────────────────────────────────────
export default function AddTransaction({
  onClose, onSaveAndContinue = null, editTransaction = null, copyTransaction = null,
  planTransaction = null,
  bookmarkTransaction = null,
  prefillDate = null, prefillAccount = null, prefillCategory = null,
  prefillType = null, prefillFromAccount = null, prefillToAccount = null, prefillAmount = null, prefillNote = null, prefillTags = null,
  prefillSubAccount = null,
  prefillInvestment = null,
  backInterceptRef = null, onSaveInstalment = null
}) {
  const { state, navigate, addTransaction, updateTransaction, deleteTransaction, createRecurringRule, modifyRecurringRule, removeRecurringRule, updateInstalmentSiblings, advancePlanDueDate, recordBookmarkUsage, load, showDescription } = useApp();
  const { accounts = [], categories = {}, transactions = [], investmentPlans = [] } = state || {};
  const isEdit = !!editTransaction;

  // Helper to check if an account belongs to Investments group
  const isInvestmentAccount = useCallback((name) => {
    if (!name) return false;
    const a = (accounts || []).find(acc => (acc.name || acc || '').toLowerCase() === String(name).toLowerCase());
    return a?.group?.toLowerCase() === 'investments';
  }, [accounts]);

  // Robust helper to extract and deduplicate subaccount string names regardless of data shape or source
  const getSubAccountNames = useCallback((acctObj) => {
    if (!acctObj) return [];
    const subs = Array.isArray(acctObj.subAccounts) ? acctObj.subAccounts : (acctObj.subAccounts ? Array.from(acctObj.subAccounts) : []);
    const extracted = subs.map(s => (typeof s === 'string' ? s : (s?.name || s?.id || '')).trim()).filter(Boolean);

    // Guaranteed canonical defaults for parent accounts
    const acctName = String(acctObj.name || acctObj || '').trim().toLowerCase();
    let canonicalDefaults = [];
    if (acctName === 'mutual funds tax saver') canonicalDefaults = ['Ak ETMoney'];
    else if (acctName === 'liquid mutual funds') canonicalDefaults = ['Fareeda Groww', 'Ammi Groww', 'Ak ETMoney'];
    else if (acctName === 'share market') canonicalDefaults = ['Zerodha', 'Fareeda Groww'];

    const rawList = [...extracted, ...canonicalDefaults];

    // Universal case-insensitive deduplication preserving clean display casing
    const seen = new Set();
    const unique = [];
    for (const name of rawList) {
      const key = name.trim().toLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        unique.push(name.trim());
      }
    }
    return unique;
  }, []);

  // Compute sub-account balances to sort them by highest balance
  const subAcctBalances = useMemo(() => {
    const map = {};
    const looksNumeric = (s) => s !== '' && !isNaN(parseFloat(s)) && isFinite(String(s).trim());
    const txnAmountLocal = (t) => parseFloat(t.INR || t.Amount || t.amount || 0);
    
    for (const t of transactions) {
      const amt = txnAmountLocal(t);
      const type = String(t['Income/Expense'] || '').trim();
      const acct = String(t.Account || '').trim();
      const fromAcct = String(t.FromAccount || t.Account || '').trim();
      const dest = String(t.ToAccount || '').trim();
      
      const sub = String(t.SubAccount || t.sub_account || '').trim();
      const fromSub = String(t.FromSubAccount || t.from_sub_account || '').trim();
      const toSub = String(t.ToSubAccount || t.to_sub_account || '').trim();

      if (type === 'Income') {
        const targetAcct = dest || acct;
        const targetSub = toSub || sub;
        if (targetAcct && targetSub && !looksNumeric(targetAcct)) {
          if (!map[targetAcct]) map[targetAcct] = {};
          map[targetAcct][targetSub] = (map[targetAcct][targetSub] || 0) + amt;
        }
      } else if (type === 'Expense') {
        const targetAcct = fromAcct || acct;
        const targetSub = fromSub || sub;
        if (targetAcct && targetSub && !looksNumeric(targetAcct)) {
          if (!map[targetAcct]) map[targetAcct] = {};
          map[targetAcct][targetSub] = (map[targetAcct][targetSub] || 0) - amt;
        }
      } else if (type === 'Transfer-Out') {
        if (fromAcct && fromSub && !looksNumeric(fromAcct)) {
          if (!map[fromAcct]) map[fromAcct] = {};
          map[fromAcct][fromSub] = (map[fromAcct][fromSub] || 0) - amt;
        }
        if (dest && toSub && !looksNumeric(dest)) {
          if (!map[dest]) map[dest] = {};
          map[dest][toSub] = (map[dest][toSub] || 0) + amt;
        }
      }
    }
    return map;
  }, [transactions]);

  const getSortedSubs = useCallback((acctObj) => {
    if (!acctObj) return [];
    const names = getSubAccountNames(acctObj);
    if (!names.length) return [];
    const name = acctObj.name || acctObj;
    const sorted = [...names].sort((a, b) => {
      const balA = subAcctBalances[name]?.[a] ?? 0;
      const balB = subAcctBalances[name]?.[b] ?? 0;
      return balB - balA;
    });

    // Universal deduplication guarantee
    const seen = new Set();
    const result = [];
    for (const s of sorted) {
      const key = s.trim().toLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        result.push(s);
      }
    }
    return result;
  }, [getSubAccountNames, subAcctBalances]);
  const isCopy = !!copyTransaction;

  // Reorder overlay state (stays inside AddTransaction — no navigation needed)
  const [reorderScreen, setReorderScreen] = useState(null);

  // Dedicated Investment Plan (SIP) picker modal state
  const [showPlanPicker, setShowPlanPicker] = useState(false);

  const handleSelectPlan = useCallback((p) => {
    const invTxnType = (p.investment_type || 'BUY').toUpperCase();
    const today = toInputDate(new Date());
    const nowTime = nowTimeStr();

    setForm(prev => ({
      ...prev,
      type: 'Investment',
      // Reset execution values for this month's actual execution
      date: today,
      time: nowTime,
      amount: '',
      tradeValue: '',
      quantity: '',
      unitPrice: '',
      costBasis: '',
      actualAmount: '',
      realizedPnl: '',
      brokerageCharges: '',
      exchangeCharges: '',
      sttCharges: '',
      sebiCharges: '',
      stampDutyCharges: '',
      gstCharges: '',
      dpCharges: '',
      cdslCharges: '',
      otherCharges: '',
      
      // Copy template & routing fields from Plan
      investmentTransactionType: invTxnType,
      owner: p.owner || prev.owner || 'Myself',
      investmentAccount: p.investment_account || prev.investmentAccount || '',
      account: p.investment_account || prev.investmentAccount || '',
      fundingAccount: invTxnType === 'BUY' ? (p.funding_account || prev.fundingAccount || '') : '',
      settlementAccount: invTxnType === 'SELL' ? (p.funding_account || prev.settlementAccount || '') : '',
      subAccount: p.sub_account || prev.subAccount || '',
      brokerage: p.sub_account || p.brokerage || prev.brokerage || '',
      securitySymbol: p.security_symbol || prev.securitySymbol || '',
      securityDisplayName: p.security_name || p.name || prev.securityDisplayName || '',
      securityISIN: p.security_isin || prev.securityISIN || '',
      folio: p.folio || prev.folio || '',
      holdingMode: p.holding_mode || prev.holdingMode || 'DEMAT',
      note: p.note || p.name || prev.note || '',
      description: p.description || prev.description || '',
      tags: getUserFacingTags(p.tags || prev.tags || '').join(', '),
      planId: p.id,
      source: 'Investment Plan',
    }));

    setShowPlanPicker(false);
  }, []);

  // Picker state for inline sheet below form
  const [pickerState, setPickerState] = useState(null); // {type, label, value, items, recent, onSelect, exclude?, onReorder?}

  // Refs for focus flow
  const amountRef = useRef(null);
  const noteRef = useRef(null);
  const accountRef = useRef(null);
  const subAccountRef = useRef(null);
  const fromRef = useRef(null);
  const fromSubAccountRef = useRef(null);
  const toRef = useRef(null);
  const toSubAccountRef = useRef(null);
  const categoryRef = useRef(null);
  const subcatRef = useRef(null);
  const fundingAccountRef = useRef(null);
  const secRef = useRef(null);
  const quantityRef = useRef(null);
  const unitPriceRef = useRef(null);
  const tradeValueRef = useRef(null);
  const costBasisRef = useRef(null);
  const actualAmountRef = useRef(null);
  const descriptionRef = useRef(null);

  const lastTime = useMemo(() => {
    if (!transactions.length) return nowTimeStr();
    let latest = transactions[0];
    for (let i = 1; i < transactions.length; i++) {
      const t = transactions[i];
      if ((t.created_at || '') > (latest.created_at || '')) {
        latest = t;
      }
    }
    return latest?.Time || nowTimeStr();
  }, [transactions]);

  const lastTimeForDate = useMemo(() => {
    if (!prefillDate || !transactions.length) return null;
    let latest = null;
    for (const t of transactions) {
      if (t.Date !== prefillDate) continue;
      if (prefillAccount && (t.Account || t.FromAccount) !== prefillAccount && t.ToAccount !== prefillAccount) continue;
      if (prefillCategory && t.Category !== prefillCategory) continue;
      if (!latest || (t.Time && t.Time > (latest.Time || '')) || (t.created_at || '') > (latest.created_at || '')) {
        latest = t;
      }
    }
    return latest?.Time || null;
  }, [prefillDate, prefillAccount, prefillCategory, transactions]);

  const [form, setForm] = useState(() => {
    if (isEdit) {
      const t = editTransaction;
      const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
      const isInv = Boolean(
        invType === 'BUY' ||
        invType === 'SELL' ||
        (t.SecuritySymbol && t.SecurityISIN)
      );

      let rt = t['Income/Expense'] || 'Expense';
      if (rt === 'Transfer') rt = 'Transfer-Out';
      if (isInv && (invType === 'BUY' || invType === 'SELL')) {
        rt = invType;
      }

      // Strip (x/x) instalment suffix from Note so user sees clean note in edit form
      const cleanNote = stripInstalmentSuffix(t.Note || t.note || '');
      let dispAmt = String(t.TradeValue || t.trade_value || t.INR || t.Amount || t.amount || '');
      const dispActual = t.ActualAmount !== undefined && t.ActualAmount !== null && t.ActualAmount !== ''
        ? String(t.ActualAmount)
        : (t.actual_amount !== undefined && t.actual_amount !== null && t.actual_amount !== '' ? String(t.actual_amount) : '');

      const rawMode = t.SettlementMode || t.settlement_mode || '';
      const initialSettlementMode = rawMode && String(rawMode).trim().toUpperCase() === 'BREAKDOWN' ? 'BREAKDOWN' : 'ACTUAL';

      let initialAccount = rt.startsWith('Transfer') ? '' : (t.Account || t.FromAccount || '');
      let initialInvestmentAccount = '';
      let initialSubAccount = t.SubAccount || t.sub_account || t.FromSubAccount || t.to_sub_account || t.Brokerage || t.brokerage || '';
      let initialFundingAccount = (t.FromAccount && t.FromAccount !== t.Account ? t.FromAccount : '') || (t.ToAccount && t.ToAccount !== t.Account ? t.ToAccount : '');
      let initialSettlementAccount = '';

      if (isInv) {
        const res = resolveInvestmentAccounts(t, accounts);
        initialInvestmentAccount = res.investmentAccount || t.InvestmentAccount || t.Category || t.ToAccount || '';
        initialAccount = initialInvestmentAccount;
        if (res.invType === 'BUY') {
          initialFundingAccount = res.bankAccount;
        } else {
          initialSettlementAccount = res.bankAccount;
        }
        if (res.subAccount) initialSubAccount = res.subAccount;
      }

      // Extract tags for ownership, folio, holding mode
      const rawTags = t.Tags || t.tags || '';
      const extractTag = (tagsStr, key) => {
        if (!tagsStr) return '';
        const m = String(tagsStr).match(new RegExp(`(?:^|[|,]\\s*)${key}:\\s*([^|,]+)`, 'i'));
        return m ? m[1].trim() : '';
      };
      const rawOwnership = (
        t.OwnershipTag ||
        t.ownership_tag ||
        extractTag(rawTags, 'Ownership') ||
        extractTag(t.Description || '', 'Ownership') ||
        ''
      ).toUpperCase().trim();

      let initialOwner = 'Myself';
      if (rawOwnership === 'EXTERNAL' || rawOwnership === 'FATHER_EXTERNAL' || rawOwnership === 'EXTERNAL_FATHER') {
        initialOwner = 'External';
      } else if (rawOwnership === 'PERSONAL') {
        initialOwner = 'Myself';
      } else if ((t.Note || '').toLowerCase().includes('father') || (t.Description || '').toLowerCase().includes('father') || (t.Description || '').toLowerCase().includes('external')) {
        initialOwner = 'External';
      }

      const initialFolio = extractTag(rawTags, 'Folio') || t.FolioNumber || t.folio_number || '';
      let initialHoldingMode = t.HoldingMode || t.holding_mode || extractTag(rawTags, 'Mode') || '';
      if (!initialHoldingMode && initialSubAccount) {
        if (initialSubAccount.toLowerCase().includes('groww') || initialSubAccount.toLowerCase().includes('zerodha')) initialHoldingMode = 'DEMAT';
        else if (initialSubAccount.toLowerCase().includes('etmoney')) initialHoldingMode = 'NON_DEMAT';
      }

      let loadedCdsl = (t.CDSLCharges !== undefined && t.CDSLCharges !== null && t.CDSLCharges !== '')
        ? parseFloat(t.CDSLCharges)
        : ((t.cdsl_charges !== undefined && t.cdsl_charges !== null && t.cdsl_charges !== '') ? parseFloat(t.cdsl_charges) : null);

      let loadedOther = (t.OtherCharges !== undefined && t.OtherCharges !== null && t.OtherCharges !== '')
        ? parseFloat(t.OtherCharges)
        : ((t.other_charges !== undefined && t.other_charges !== null && t.other_charges !== '') ? parseFloat(t.other_charges) : 0);

      let loadedGst = (t.GSTCharges !== undefined && t.GSTCharges !== null && t.GSTCharges !== '')
        ? parseFloat(t.GSTCharges)
        : ((t.gst_charges !== undefined && t.gst_charges !== null && t.gst_charges !== '') ? parseFloat(t.gst_charges) : null);

      const loadedTotal = parseFloat(t.TotalCharges !== undefined ? t.TotalCharges : (t.total_charges || 0)) || 0;
      const loadedBrokerage = parseFloat(t.BrokerageCharges !== undefined ? t.BrokerageCharges : (t.brokerage_charges || 0)) || 0;
      const loadedDp = parseFloat(t.DPCharges !== undefined ? t.DPCharges : (t.dp_charges || 0)) || 0;
      const loadedStt = parseFloat(t.STTCharges !== undefined ? t.STTCharges : (t.stt_charges || 0)) || 0;
      const loadedExchange = parseFloat(t.ExchangeCharges !== undefined ? t.ExchangeCharges : (t.exchange_charges || 0)) || 0;
      const loadedSebi = parseFloat(t.SEBICharges !== undefined ? t.SEBICharges : (t.sebi_charges || 0)) || 0;
      const loadedStamp = parseFloat(t.StampDutyCharges !== undefined ? t.StampDutyCharges : (t.stamp_duty_charges || 0)) || 0;

      // Backward compatibility / legacy recovery for CDSL DP charges:
      if ((loadedCdsl === null || loadedCdsl === 0) && isInv && invType === 'SELL') {
        if (loadedOther === 3.25 || loadedOther === 3.5) {
          loadedCdsl = loadedOther;
          loadedOther = 0;
        } else if (loadedOther > 3.25 && loadedTotal > 0) {
          const remWith325 = Math.round((loadedTotal - (loadedBrokerage + loadedDp + loadedStt + loadedExchange + loadedSebi + loadedStamp + 3.25 + (loadedOther - 3.25))) * 100) / 100;
          const expectedGst = Math.round((loadedBrokerage + loadedDp + 3.25 + loadedExchange + loadedSebi) * 0.18);
          if (remWith325 === expectedGst || remWith325 === 0) {
            loadedCdsl = 3.25;
            loadedOther = Math.round((loadedOther - 3.25) * 100) / 100;
          }
        }
      }

      // Backward compatibility / legacy recovery for GST:
      if ((loadedGst === null || loadedGst === 0) && loadedTotal > 0 && isInv) {
        const nonGstSum = Math.round((loadedBrokerage + loadedDp + (loadedCdsl || 0) + loadedStt + loadedExchange + loadedSebi + loadedStamp + loadedOther) * 100) / 100;
        const diff = Math.round((loadedTotal - nonGstSum) * 100) / 100;
        if (diff > 0) {
          const taxableBase = loadedBrokerage + loadedDp + (loadedCdsl || 0) + loadedExchange + loadedSebi;
          const calcGstRound = Math.round(taxableBase * 0.18);
          const calcGstDec = Math.round(taxableBase * 0.18 * 100) / 100;
          if (diff === calcGstRound || diff === calcGstDec || Math.abs(diff - calcGstRound) <= 1) {
            loadedGst = diff;
          }
        }
      }

      return {
        type: isInv ? 'Investment' : rt,
        amount: dispAmt,
        date: toInputDate(t.Date || t.date) || todayVal(),
        time: toInputTime(t.Time || t.time, lastTime),
        investmentAccount: initialInvestmentAccount,
        account: initialAccount,
        fromAccount: rt.startsWith('Transfer') ? (t.Account || t.FromAccount || '') : '',
        toAccount: rt.startsWith('Transfer') ? (t.ToAccount || '') : '',
        category: t.Category || '',
        subcategory: t.Subcategory && t.Subcategory !== 'Default' ? t.Subcategory : '',
        note: cleanNote,
        description: t.Description || t.description || '',
        tags: getUserFacingTags(t.Tags || t.tags || '').join(', '),
        receipt_image: t.receipt_image || '',
        warranty_expiry: t.warranty_expiry || '',
        serial_no: t.serial_no || '',
        subAccount: initialSubAccount,
        fromSubAccount: t.FromSubAccount || t.from_sub_account || '',
        toSubAccount: t.ToSubAccount || t.to_sub_account || '',
        fundingAccount: initialFundingAccount,
        settlementAccount: initialSettlementAccount,
        // Investment specific state
        owner: initialOwner,
        folio: initialFolio,
        holdingMode: initialHoldingMode,
        showAdvanced: false,
        investmentTransactionType: isInv ? (invType || (rt === 'BUY' || rt === 'SELL' ? rt : 'BUY')) : '',
        settlementMode: initialSettlementMode,
        securitySymbol: t.SecuritySymbol || t.security_symbol || '',
        securityDisplayName: t.SecurityDisplayName || t.security_display_name || cleanNote || '',
        securityISIN: t.SecurityISIN || t.security_isin || '',
        quantity: String(Math.abs(parseFloat(t.Quantity || t.quantity || t.PositionQuantityChange || t.position_qty_change || 0)) || ''),
        unitPrice: String(t.UnitPrice || t.unit_price || ''),
        tradeValue: String(t.TradeValue || t.trade_value || dispAmt || ''),
        actualAmount: dispActual,
        costBasis: String(t.CostBasis || t.cost_basis || ''),
        realizedPnl: String(t.RealizedPnl || t.realized_pnl || ''),
        brokerageCharges: String(t.BrokerageCharges !== undefined && t.BrokerageCharges !== '' ? t.BrokerageCharges : (t.brokerage_charges !== undefined && t.brokerage_charges !== '' ? t.brokerage_charges : '')),
        exchangeCharges: String(t.ExchangeCharges !== undefined && t.ExchangeCharges !== '' ? t.ExchangeCharges : (t.exchange_charges !== undefined && t.exchange_charges !== '' ? t.exchange_charges : '')),
        sttCharges: String(t.STTCharges !== undefined && t.STTCharges !== '' ? t.STTCharges : (t.stt_charges !== undefined && t.stt_charges !== '' ? t.stt_charges : '')),
        sebiCharges: String(t.SEBICharges !== undefined && t.SEBICharges !== '' ? t.SEBICharges : (t.sebi_charges !== undefined && t.sebi_charges !== '' ? t.sebi_charges : '')),
        stampDutyCharges: String(t.StampDutyCharges !== undefined && t.StampDutyCharges !== '' ? t.StampDutyCharges : (t.stamp_duty_charges !== undefined && t.stamp_duty_charges !== '' ? t.stamp_duty_charges : '')),
        gstCharges: loadedGst !== null && loadedGst !== undefined ? String(loadedGst) : '',
        dpCharges: String(t.DPCharges !== undefined && t.DPCharges !== '' ? t.DPCharges : (t.dp_charges !== undefined && t.dp_charges !== '' ? t.dp_charges : '')),
        cdslCharges: loadedCdsl !== null && loadedCdsl !== undefined ? String(loadedCdsl) : '',
        otherCharges: loadedOther ? String(loadedOther) : '',
        brokerage: isInv ? initialSubAccount : '',
        source: t.Source || t.source || ''
      };
    }
    if (planTransaction || copyTransaction?._fromPlan) {
      const p = planTransaction || copyTransaction._fromPlan;
      const invTxnType = (p.investment_type || p.investmentTransactionType || 'BUY').toUpperCase();
      const pAmt = p.planned_amount ? String(p.planned_amount) : '';
      return {
        type: 'Investment',
        amount: pAmt,
        date: todayVal(),
        time: nowTimeStr(),
        account: p.investment_account || p.investmentAccount || '',
        fromAccount: '',
        toAccount: '',
        category: p.investment_account || p.investmentAccount || '',
        subcategory: '',
        note: p.note || p.name || p.security_name || '',
        description: p.description || '',
        tags: getUserFacingTags(p.tags || '').join(', '),
        receipt_image: '',
        warranty_expiry: '',
        serial_no: '',
        subAccount: p.sub_account || p.subAccount || p.brokerage || '',
        fromSubAccount: invTxnType === 'BUY' ? '' : (p.sub_account || p.subAccount || p.brokerage || ''),
        toSubAccount: invTxnType === 'BUY' ? (p.sub_account || p.subAccount || p.brokerage || '') : '',
        investmentAccount: p.investment_account || p.investmentAccount || '',
        fundingAccount: invTxnType === 'BUY' ? (p.funding_account || p.fundingAccount || '') : '',
        settlementAccount: invTxnType === 'SELL' ? (p.funding_account || p.fundingAccount || '') : '',
        owner: p.owner || 'Myself',
        folio: p.folio || '',
        holdingMode: p.holding_mode || p.holdingMode || '',
        showAdvanced: false,
        investmentTransactionType: invTxnType,
        settlementMode: p.settlement_mode || 'BREAKDOWN',
        securitySymbol: p.security_symbol || p.securitySymbol || '',
        securityDisplayName: p.security_name || p.securityDisplayName || p.name || '',
        securityISIN: p.security_isin || p.securityISIN || '',
        quantity: '',
        unitPrice: '',
        tradeValue: pAmt,
        actualAmount: '',
        costBasis: '',
        realizedPnl: '',
        brokerageCharges: '',
        exchangeCharges: '',
        sttCharges: '',
        sebiCharges: '',
        stampDutyCharges: '',
        gstCharges: '',
        dpCharges: '',
        cdslCharges: '',
        otherCharges: '',
        brokerage: p.sub_account || p.subAccount || p.brokerage || '',
        source: 'Investment Plan',
        planId: p.id || null,
      };
    }
    if (isCopy) {
      const t = copyTransaction;
      const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim().toUpperCase();
      const isInv = Boolean(
        invType === 'BUY' ||
        invType === 'SELL' ||
        (t.SecuritySymbol && t.SecurityISIN) ||
        (t.AccountingClassification && t.AccountingClassification.includes('INVESTMENT'))
      );

      let rt = t['Income/Expense'] || 'Expense';
      if (rt === 'Transfer') rt = 'Transfer-Out';

      if (isInv) {
        const res = resolveInvestmentAccounts(t, accounts);
        const invTxnType = invType === 'SELL' ? 'SELL' : 'BUY';
        const initialInvestmentAccount = res.investmentAccount || t.InvestmentAccount || t.Category || t.ToAccount || '';
        const initialFundingAccount = invTxnType === 'BUY' ? res.bankAccount : '';
        const initialSettlementAccount = invTxnType === 'SELL' ? res.bankAccount : '';
        const initialSubAccount = res.subAccount || t.SubAccount || t.sub_account || t.FromSubAccount || t.to_sub_account || t.Brokerage || t.brokerage || '';

        // Extract tags for ownership, folio, holding mode
        const rawTags = t.Tags || t.tags || '';
        const extractTag = (tagsStr, key) => {
          if (!tagsStr) return '';
          const m = String(tagsStr).match(new RegExp(`(?:^|[|,]\\s*)${key}:\\s*([^|,]+)`, 'i'));
          return m ? m[1].trim() : '';
        };
        const rawOwnership = (
          t.OwnershipTag ||
          t.ownership_tag ||
          extractTag(rawTags, 'Ownership') ||
          extractTag(t.Description || '', 'Ownership') ||
          ''
        ).toUpperCase().trim();

        let initialOwner = 'Myself';
        if (rawOwnership === 'EXTERNAL' || rawOwnership === 'FATHER_EXTERNAL' || rawOwnership === 'EXTERNAL_FATHER') {
          initialOwner = 'External';
        } else if (rawOwnership === 'PERSONAL') {
          initialOwner = 'Myself';
        } else if ((t.Note || '').toLowerCase().includes('father') || (t.Description || '').toLowerCase().includes('father') || (t.Description || '').toLowerCase().includes('external')) {
          initialOwner = 'External';
        }

        const initialFolio = extractTag(rawTags, 'Folio') || t.FolioNumber || t.folio_number || '';
        let initialHoldingMode = t.HoldingMode || t.holding_mode || extractTag(rawTags, 'Mode') || '';
        if (!initialHoldingMode && initialSubAccount) {
          if (initialSubAccount.toLowerCase().includes('groww') || initialSubAccount.toLowerCase().includes('zerodha')) initialHoldingMode = 'DEMAT';
          else if (initialSubAccount.toLowerCase().includes('etmoney')) initialHoldingMode = 'NON_DEMAT';
        }

        const rawMode = t.SettlementMode || t.settlement_mode || '';
        const initialSettlementMode = rawMode && String(rawMode).trim().toUpperCase() === 'BREAKDOWN' ? 'BREAKDOWN' : 'ACTUAL';
        const cleanNote = stripInstalmentSuffix(t.Note || t.note || '');

        return {
          type: 'Investment',
          amount: '',
          date: toInputDate(t.Date || t.date) || todayVal(),
          time: toInputTime(t.Time || t.time, t._copyMode === 'today' ? nowTimeStr() : '00:00'),
          account: initialInvestmentAccount,
          fromAccount: '',
          toAccount: '',
          category: t.Category || initialInvestmentAccount || '',
          subcategory: t.Subcategory && t.Subcategory !== 'Default' ? t.Subcategory : '',
          note: cleanNote,
          description: t.Description || t.description || '',
          tags: getUserFacingTags(t.Tags || t.tags || '').join(', '),
          receipt_image: '',
          warranty_expiry: '',
          serial_no: '',
          subAccount: initialSubAccount,
          fromSubAccount: invTxnType === 'BUY' ? '' : initialSubAccount,
          toSubAccount: invTxnType === 'BUY' ? initialSubAccount : '',
          investmentAccount: initialInvestmentAccount,
          fundingAccount: initialFundingAccount,
          settlementAccount: initialSettlementAccount,
          owner: initialOwner,
          folio: initialFolio,
          holdingMode: initialHoldingMode,
          showAdvanced: false,
          investmentTransactionType: invTxnType,
          settlementMode: initialSettlementMode,
          securitySymbol: t.SecuritySymbol || t.security_symbol || '',
          securityDisplayName: t.SecurityDisplayName || t.security_display_name || cleanNote || '',
          securityISIN: t.SecurityISIN || t.security_isin || '',
          quantity: '',
          unitPrice: '',
          tradeValue: '',
          actualAmount: '',
          costBasis: '',
          realizedPnl: '',
          brokerageCharges: '',
          exchangeCharges: '',
          sttCharges: '',
          sebiCharges: '',
          stampDutyCharges: '',
          gstCharges: '',
          dpCharges: '',
          otherCharges: '',
          brokerage: initialSubAccount,
          source: t.Source || t.source || 'Manual'
        };
      }

      return {
        type: rt,
        amount: String(t.INR || t.Amount || t.amount || ''),
        date: toInputDate(t.Date || t.date) || todayVal(),
        time: toInputTime(t.Time || t.time, t._copyMode === 'today' ? nowTimeStr() : '00:00'),
        account: rt.startsWith('Transfer') ? '' : (t.Account || ''),
        fromAccount: rt.startsWith('Transfer') ? (t.Account || t.FromAccount || '') : '',
        toAccount: rt.startsWith('Transfer') ? (t.ToAccount || '') : '',
        category: t.Category || '',
        subcategory: t.Subcategory && t.Subcategory !== 'Default' ? t.Subcategory : '',
        note: t.Note || '',
        description: t.Description || '',
        tags: getUserFacingTags(t.Tags || t.tags || '').join(', '),
        receipt_image: '',
        warranty_expiry: '',
        serial_no: '',
        subAccount: t.SubAccount || t.sub_account || '',
        fromSubAccount: t.FromSubAccount || t.from_sub_account || t.SubAccount || t.sub_account || '',
        toSubAccount: t.ToSubAccount || t.to_sub_account || '',
        investmentAccount: '',
        fundingAccount: '',
        settlementAccount: '',
        owner: 'Myself',
        folio: '',
        holdingMode: '',
        showAdvanced: false,
        investmentTransactionType: 'BUY',
        settlementMode: 'BREAKDOWN',
        securitySymbol: '',
        securityDisplayName: '',
        securityISIN: '',
        quantity: '',
        unitPrice: '',
        tradeValue: '',
        actualAmount: '',
        costBasis: '',
        realizedPnl: '',
        brokerageCharges: '',
        exchangeCharges: '',
        sttCharges: '',
        sebiCharges: '',
        stampDutyCharges: '',
        gstCharges: '',
        dpCharges: '',
        cdslCharges: '',
        otherCharges: '',
        brokerage: '',
        source: ''
      };
    }
    if (bookmarkTransaction) {
      const b = bookmarkTransaction;
      const td = b.template_data || {};
      const bType = b.transaction_type || 'Expense';
      const normType = bType === 'Transfer' ? 'Transfer-Out' : bType;
      return {
        type: normType,
        amount: td.amount !== undefined && td.amount !== null && String(td.amount).trim() !== '' ? String(td.amount) : '',
        date: todayVal(),
        time: nowTimeStr(),
        investmentAccount: '',
        account: normType.startsWith('Transfer') ? '' : (td.account || ''),
        fromAccount: normType.startsWith('Transfer') ? (td.from_account || td.account || '') : '',
        toAccount: normType.startsWith('Transfer') ? (td.to_account || '') : '',
        category: td.category || '',
        subcategory: td.subcategory && td.subcategory !== 'Default' ? td.subcategory : '',
        note: td.note || '',
        description: td.description || '',
        tags: getUserFacingTags(td.tags || '').join(', '),
        receipt_image: '',
        warranty_expiry: '',
        serial_no: '',
        subAccount: td.sub_account || '',
        fromSubAccount: td.from_sub_account || td.sub_account || '',
        toSubAccount: td.to_sub_account || '',
        fundingAccount: '',
        settlementAccount: '',
        owner: 'Myself',
        folio: '',
        holdingMode: '',
        showAdvanced: false,
        investmentTransactionType: 'BUY',
        settlementMode: 'BREAKDOWN',
        securitySymbol: '',
        securityDisplayName: '',
        securityISIN: '',
        quantity: '',
        unitPrice: '',
        tradeValue: '',
        actualAmount: '',
        costBasis: '',
        realizedPnl: '',
        brokerageCharges: '',
        exchangeCharges: '',
        sttCharges: '',
        sebiCharges: '',
        stampDutyCharges: '',
        gstCharges: '',
        dpCharges: '',
        cdslCharges: '',
        otherCharges: '',
        brokerage: '',
        source: 'Bookmark'
      };
    }
    const invPre = prefillInvestment || {};
    return {
      type: (prefillType === 'Transfer' ? 'Transfer-Out' : prefillType) || 'Expense',
      amount: prefillAmount ? String(prefillAmount) : '',
      date: prefillDate ? (toInputDate(prefillDate) || todayVal()) : todayVal(),
      time: prefillDate && lastTimeForDate ? lastTimeForDate : nowTimeStr(),
      investmentAccount: invPre.investmentAccount || '',
      account: prefillAccount || invPre.investmentAccount || '',
      fromAccount: prefillFromAccount || '',
      toAccount: prefillToAccount || '',
      category: prefillCategory || '',
      subcategory: '',
      note: prefillNote || invPre.note || '',
      description: '',
      tags: getUserFacingTags(prefillTags || '').join(', '),
      receipt_image: '',
      warranty_expiry: '',
      serial_no: '',
      subAccount: prefillSubAccount || invPre.subAccount || '',
      fromSubAccount: prefillSubAccount || invPre.subAccount || '',
      toSubAccount: '',
      fundingAccount: invPre.fundingAccount || '',
      settlementAccount: invPre.settlementAccount || '',
      owner: invPre.owner || 'Myself',
      folio: invPre.folio || '',
      holdingMode: invPre.holdingMode || '',
      showAdvanced: false,
      investmentTransactionType: invPre.investmentTransactionType || 'BUY',
      settlementMode: 'BREAKDOWN',
      securitySymbol: invPre.securitySymbol || '',
      securityDisplayName: invPre.securityDisplayName || '',
      securityISIN: invPre.securityISIN || '',
      quantity: '',
      unitPrice: invPre.unitPrice || '',
      tradeValue: '',
      actualAmount: '',
      costBasis: '',
      realizedPnl: '',
      brokerageCharges: '',
      exchangeCharges: '',
      sttCharges: '',
      sebiCharges: '',
      stampDutyCharges: '',
      gstCharges: '',
      dpCharges: '',
      cdslCharges: '',
      otherCharges: '',
      brokerage: '',
      source: ''
    };
  });

  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [chargesManuallyEdited, setChargesManuallyEdited] = useState(false);
  const [allQtySelected, setAllQtySelected] = useState(false);
  const [noteSugs, setNoteSugs] = useState([]);
  const [selectedNoteIdx, setSelectedNoteIdx] = useState(-1);
  const [splitSelectedNoteIdx, setSplitSelectedNoteIdx] = useState(-1);
  const [initialSystemTags] = useState(() => {
    if (!prefillTags) return [];
    return (Array.isArray(prefillTags) ? prefillTags : String(prefillTags).split(/[,|\n]/))
      .map(t => t.trim())
      .filter(isSystemTag);
  });
  const [noteFocused, setNoteFocused] = useState(false);
  const formRefLatest = useRef(form);
  formRefLatest.current = form;

  // Tags Accordion state
  const [isTagsExpanded, setIsTagsExpanded] = useState(false);

  const selectedTagsCount = useMemo(() => {
    return getUserFacingTags(form.tags || '').length;
  }, [form.tags]);

  const handleNumberFocus = useCallback((e) => {
    setPickerState(null);
    try {
      e.target.select();
    } catch { /* ignore */ }
  }, []);

  const handleNumberContextMenu = useCallback((e) => {
    e.preventDefault();
  }, []);

  // Centralized Sequential Auto-Focus mechanism
  const goNextEmpty = useCallback((justFilled) => {
    const currentForm = formRefLatest.current;
    const snap = { ...currentForm };
    if (justFilled) {
      if (justFilled.key) snap[justFilled.key] = justFilled.val;
      Object.assign(snap, justFilled);
    }
    const currentType = snap.type || 'Expense';
    const isTransferMode = currentType === 'Transfer-Out';
    const isInvestmentMode = currentType === 'Investment';

    setTimeout(() => {
      if (isInvestmentMode) {
        // 1. Investment Account
        if (!snap.investmentAccount && !snap.account) {
          accountRef.current?.open();
          return;
        }
        // 2. Platform / Subaccount
        const acctName = snap.investmentAccount || snap.account;
        const acctObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (acctName || '').toLowerCase());
        const subs = getSortedSubs(acctObj);
        if (subs.length > 0 && !snap.subAccount) {
          subAccountRef.current?.open ? subAccountRef.current.open() : subAccountRef.current?.focus();
          return;
        }
        // 3. Funding / Settlement Account (applicable only for Myself)
        const isMyself = !snap.owner || snap.owner === 'Myself';
        if (isMyself && !snap.fundingAccount && !snap.settlementAccount) {
          fundingAccountRef.current?.focus();
          return;
        }
        // 4. Security
        if (!snap.securitySymbol || !snap.securitySymbol.trim()) {
          secRef.current?.focus();
          return;
        }
        // 5. Units / Quantity
        if (!snap.quantity || parseFloat(snap.quantity) === 0 || isNaN(parseFloat(snap.quantity))) {
          quantityRef.current?.focus();
          return;
        }
        // 6. NAV / Price
        if (!snap.unitPrice || parseFloat(snap.unitPrice) === 0 || isNaN(parseFloat(snap.unitPrice))) {
          unitPriceRef.current?.focus();
          return;
        }
        // 7. Trade Value
        if (!snap.tradeValue && !snap.amount) {
          tradeValueRef.current?.focus();
          return;
        }
        // 8. Cost Basis (for SELL)
        if ((snap.investmentTransactionType || 'BUY') === 'SELL' && (!snap.costBasis || isNaN(parseFloat(snap.costBasis)))) {
          costBasisRef.current?.focus();
          return;
        }
        // 9. Actual Paid / Received (for ACTUAL mode if blank, applicable for Myself)
        if (isMyself && (snap.settlementMode || 'ACTUAL') === 'ACTUAL' && (!snap.actualAmount || isNaN(parseFloat(snap.actualAmount)))) {
          actualAmountRef.current?.focus();
          return;
        }
        // 10. Note
        if (!snap.note || !snap.note.trim()) {
          noteRef.current?.focus();
          return;
        }
      } else if (isTransferMode) {
        // 1. From Account
        if (!snap.fromAccount) {
          fromRef.current?.open();
          return;
        }
        // 2. From Sub Account
        const fromObj = (accounts || []).find(a => a.name === snap.fromAccount);
        const fromSubs = getSortedSubs(fromObj);
        if (fromSubs.length > 0 && !snap.fromSubAccount) {
          fromSubAccountRef.current?.open ? fromSubAccountRef.current.open() : fromSubAccountRef.current?.focus();
          return;
        }
        // 3. To Account
        if (!snap.toAccount) {
          toRef.current?.open();
          return;
        }
        // 4. To Sub Account
        const toObj = (accounts || []).find(a => a.name === snap.toAccount);
        const toSubs = getSortedSubs(toObj);
        if (toSubs.length > 0 && !snap.toSubAccount) {
          toSubAccountRef.current?.open ? toSubAccountRef.current.open() : toSubAccountRef.current?.focus();
          return;
        }
        // 5. Amount
        if (!snap.amount || parseFloat(snap.amount) === 0 || isNaN(parseFloat(snap.amount))) {
          amountRef.current?.focus();
          return;
        }
        // 6. Note
        if (!snap.note || !snap.note.trim()) {
          noteRef.current?.focus();
          return;
        }
      } else {
        // Expense or Income
        // 1. Account
        if (!snap.account) {
          accountRef.current?.open();
          return;
        }
        // 2. Sub Account
        const acctObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (snap.account || '').toLowerCase());
        const subs = getSortedSubs(acctObj);
        if (subs.length > 0 && !snap.subAccount) {
          subAccountRef.current?.open ? subAccountRef.current.open() : subAccountRef.current?.focus();
          return;
        }
        // 3. Category
        if (!snap.category) {
          categoryRef.current?.open();
          return;
        }
        // 4. Subcategory
        const catSubs = (categories?.[snap.category]?.subcategories || []).filter(s => s && s !== 'Default');
        if (catSubs.length > 0 && !snap.subcategory) {
          subcatRef.current?.open();
          return;
        }
        // 5. Amount
        if (!snap.amount || parseFloat(snap.amount) === 0 || isNaN(parseFloat(snap.amount))) {
          amountRef.current?.focus();
          return;
        }
        // 6. Note
        if (!snap.note || !snap.note.trim()) {
          noteRef.current?.focus();
          return;
        }
      }
    }, 120);
  }, [accounts, categories, getSortedSubs]);

  const afterCategory = useCallback((catVal, freshSubs) => {
    setTimeout(() => {
      if (freshSubs && freshSubs.length > 0) {
        subcatRef.current?.open();
      } else {
        goNextEmpty({ key: 'category', val: catVal });
      }
    }, 120);
  }, [goNextEmpty]);

  // SMS / UPI Parser State
  const [smsModal, setSmsModal] = useState(false);
  const [smsInputText, setSmsInputText] = useState('');
  const [smsFeedback, setSmsFeedback] = useState('');
  const [viewingReceipt, setViewingReceipt] = useState(false);
  const fileInputRef = useRef(null);

  // Recurring
  const [showRecurring, setShowRecurring] = useState(false);
  const [recurringConfig, setRecurringConfig] = useState(null); // {type, totalDays?, scheduleMode, frequency?}

  const isSplitEdit = Boolean(isEdit && editTransaction?.split_group_id && !editTransaction.split_group_id.startsWith('inv_charge_'));

  const splitGroupTransactions = useMemo(() => {
    if (!isSplitEdit) return [];
    const group = (transactions || []).filter(t => t.split_group_id === editTransaction.split_group_id);
    if (group.length > 0) {
      return [...group].sort((a, b) => {
        const ta = a.created_at || a.Date || '';
        const tb = b.created_at || b.Date || '';
        return ta.localeCompare(tb);
      });
    }
    return [editTransaction];
  }, [isSplitEdit, editTransaction, transactions]);

  // Split Transaction state
  const [isSplit, setIsSplit] = useState(false);
  const [splits, setSplits] = useState(() => {
    if (isSplitEdit && splitGroupTransactions.length > 0) {
      return splitGroupTransactions.map((t, idx) => ({
        id: t._id || t.id || ('s' + (idx + 1)),
        transactionId: t._id || t.id,
        category: t.Category || t.category || '',
        subcategory: (t.Subcategory || t.subcategory || 'Default') === 'Default' ? '' : (t.Subcategory || t.subcategory || ''),
        amount: String(t.INR || t.Amount || t.amount || ''),
        note: t.Note || t.note || '',
        description: t.Description || t.description || ''
      }));
    }
    return [
      { id: 's1', category: '', subcategory: '', amount: '', note: '', description: '' },
      { id: 's2', category: '', subcategory: '', amount: '', note: '', description: '' },
    ];
  });
  const [splitNoteFocusedIdx, setSplitNoteFocusedIdx] = useState(null);
  const [splitNoteSugs, setSplitNoteSugs] = useState([]);

  const splitCategoryRefs = useRef([]);
  const splitSubcatRefs = useRef([]);
  const splitAmountRefs = useRef([]);
  const splitNoteRefs = useRef([]);
  const splitDescriptionRefs = useRef([]);
  const splitsRef = useRef(splits);

  useEffect(() => {
    splitsRef.current = splits;
  }, [splits]);

  useEffect(() => {
    splitCategoryRefs.current = splitCategoryRefs.current.slice(0, splits.length);
    splitSubcatRefs.current = splitSubcatRefs.current.slice(0, splits.length);
    splitAmountRefs.current = splitAmountRefs.current.slice(0, splits.length);
    splitNoteRefs.current = splitNoteRefs.current.slice(0, splits.length);
    splitDescriptionRefs.current = splitDescriptionRefs.current.slice(0, splits.length);
  }, [splits.length]);

  const focusSplitAmount = useCallback((targetIdx) => {
    setTimeout(() => {
      const el = splitAmountRefs.current[targetIdx];
      if (el) {
        el.focus();
        el.select?.();
      }
    }, 60);
  }, []);

  // Retain splits state for when the user explicitly chooses to split this transaction

  const allocatedSplitSum = useMemo(() => {
    return splits.reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0);
  }, [splits]);

  const splitRemaining = useMemo(() => {
    const total = parseFloat(form.amount) || 0;
    return Math.round((total - allocatedSplitSum) * 100) / 100;
  }, [form.amount, allocatedSplitSum]);

  const textInputRef = (el) => {
    if (!el) return;
    el.setAttribute('autocomplete', 'on'); el.setAttribute('autocorrect', 'on');
    el.setAttribute('spellcheck', 'true'); el.setAttribute('autocapitalize', 'sentences');
  };

  // Auto-resize textarea on mount and description changes
  React.useEffect(() => {
    const textarea = document.querySelector('.description-section textarea');
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 220) + 'px';
    }
  }, [form.description]);

  React.useEffect(() => {
    if (!backInterceptRef) return;
    if (viewingReceipt) {
      backInterceptRef.current = () => setViewingReceipt(false);
    } else if (smsModal) {
      backInterceptRef.current = () => setSmsModal(false);
    } else if (showRecurring) {
      backInterceptRef.current = () => setShowRecurring(false);
    } else if (reorderScreen) {
      backInterceptRef.current = () => setReorderScreen(null);
    } else if (pickerState) {
      backInterceptRef.current = () => setPickerState(null);
    } else {
      backInterceptRef.current = onClose;
    }
    return () => {
      if (backInterceptRef.current === onClose || reorderScreen || pickerState || showRecurring || smsModal || viewingReceipt) {
        backInterceptRef.current = null;
      }
    };
  }, [backInterceptRef, onClose, reorderScreen, pickerState, showRecurring, smsModal, viewingReceipt]);

  // Open first appropriate field on mount (add/copy/prefill)
  React.useEffect(() => {
    if (isEdit) return;
    const t = setTimeout(() => {
      goNextEmpty();
    }, 200);
    return () => clearTimeout(t);
  }, [isEdit, goNextEmpty]);

  const set = (k, v) => {
    let nextSubVal = null;
    let nextFromSubVal = null;
    let nextToSubVal = null;

    setForm(p => {
      if (k === 'type') {
        const isTransferType = v === 'Transfer-Out';
        const isInvType = v === 'Investment';

        const n = { ...p, type: v };

        if (isTransferType) {
          const fromAcct = p.account || p.fromAccount || '';
          const fromObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (fromAcct || '').toLowerCase()) || { name: fromAcct, subAccounts: [] };
          const fromSubs = getSortedSubs(fromObj);
          n.fromAccount = fromAcct;
          n.fromSubAccount = fromSubs.includes(p.subAccount || p.fromSubAccount) ? (p.subAccount || p.fromSubAccount) : '';

          const toAcct = p.toAccount || '';
          const toObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (toAcct || '').toLowerCase()) || { name: toAcct, subAccounts: [] };
          const toSubs = getSortedSubs(toObj);
          n.toAccount = toAcct;
          n.toSubAccount = toSubs.includes(p.toSubAccount) ? p.toSubAccount : '';

          n.account = '';
          n.subAccount = '';
          n.category = '';
          n.subcategory = '';
          n.investmentAccount = '';
          n.fundingAccount = '';
          n.settlementAccount = '';
          n.securitySymbol = '';
          n.quantity = '';
          n.unitPrice = '';
          n.tradeValue = '';
          n.costBasis = '';
          n.actualAmount = '';
          n.owner = 'Myself';
          n.folio = '';
          n.holdingMode = '';
          n.showAdvanced = false;
        } else if (isInvType) {
          const invAcct = p.investmentAccount || p.account || p.fromAccount || '';
          const invObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (invAcct || '').toLowerCase()) || { name: invAcct, subAccounts: [] };
          const invSubs = getSortedSubs(invObj);
          n.investmentAccount = invAcct;
          n.account = invAcct;
          n.subAccount = invSubs.includes(p.subAccount || p.fromSubAccount) ? (p.subAccount || p.fromSubAccount) : '';
          n.owner = p.owner || 'Myself';
          n.folio = p.folio || '';
          n.holdingMode = p.holdingMode || '';

          n.fromAccount = '';
          n.fromSubAccount = '';
          n.toAccount = '';
          n.toSubAccount = '';
          n.category = '';
          n.subcategory = '';
        } else {
          // Expense or Income
          const acct = p.account || p.fromAccount || '';
          const acctObj = (accounts || []).find(a => (a.name || '').toLowerCase() === (acct || '').toLowerCase()) || { name: acct, subAccounts: [] };
          const subs = getSortedSubs(acctObj);
          n.account = acct;
          n.subAccount = subs.includes(p.subAccount || p.fromSubAccount) ? (p.subAccount || p.fromSubAccount) : '';

          // Validate category for new type
          const wantType = v === 'Income' ? 'Income' : 'Expense';
          const catArr = state.categoriesArr || [];
          const validCatNames = catArr.length > 0
            ? catArr.filter(c => (c.type || 'Expense') === wantType).map(c => c.name)
            : Object.entries(categories || {}).filter(([, d]) => (d?.type || 'Expense') === wantType).map(([cn]) => cn);

          if (p.category && validCatNames.includes(p.category)) {
            n.category = p.category;
            const freshSubs = (categories?.[p.category]?.subcategories || []).filter(s => s && s !== 'Default');
            n.subcategory = freshSubs.includes(p.subcategory) ? p.subcategory : '';
          } else {
            n.category = '';
            n.subcategory = '';
          }

          n.fromAccount = '';
          n.fromSubAccount = '';
          n.toAccount = '';
          n.toSubAccount = '';
          n.investmentAccount = '';
          n.fundingAccount = '';
          n.settlementAccount = '';
          n.securitySymbol = '';
          n.quantity = '';
          n.unitPrice = '';
          n.tradeValue = '';
          n.costBasis = '';
          n.actualAmount = '';
          n.owner = 'Myself';
          n.folio = '';
          n.holdingMode = '';
          n.showAdvanced = false;
        }
        return n;
      }

      if (k === 'account') {
        const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
        const subs = getSortedSubs(matched);
        nextSubVal = subs.length > 0 ? (subs.includes(p.subAccount) ? p.subAccount : '') : '';
        return { ...p, account: v, subAccount: nextSubVal };
      }

      if (k === 'fromAccount') {
        const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
        const subs = getSortedSubs(matched);
        nextFromSubVal = subs.length > 0 ? (subs.includes(p.fromSubAccount) ? p.fromSubAccount : '') : '';
        return { ...p, fromAccount: v, fromSubAccount: nextFromSubVal };
      }

      if (k === 'toAccount') {
        const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
        const subs = getSortedSubs(matched);
        nextToSubVal = subs.length > 0 ? (subs.includes(p.toSubAccount) ? p.toSubAccount : '') : '';
        return { ...p, toAccount: v, toSubAccount: nextToSubVal };
      }

      if (k === 'investmentAccount') {
        const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
        const subs = getSortedSubs(matched);
        nextSubVal = subs.length > 0 ? (subs.includes(p.subAccount) ? p.subAccount : '') : '';
        return { ...p, investmentAccount: v, account: v, subAccount: nextSubVal };
      }

      if (k === 'category') {
        const freshSubs = (categories?.[v]?.subcategories || []).filter(s => s && s !== 'Default');
        const nextSub = freshSubs.includes(p.subcategory) ? p.subcategory : '';
        return { ...p, category: v, subcategory: nextSub };
      }

      return { ...p, [k]: v };
    });

    if (errors[k]) setErrors(p => ({ ...p, [k]: '' }));
    if (k === 'type') {
      setPickerState(null);
      setTimeout(() => {
        goNextEmpty({ key: 'type', val: v });
      }, 100);
    }
  };

  const isTransfer = form.type === 'Transfer-Out';

  const selectedAcctObj = useMemo(() => {
    const acctName = form.investmentAccount || form.account || '';
    return (accounts || []).find(a => (a.name || '').toLowerCase() === acctName.toLowerCase()) || { name: acctName, subAccounts: [] };
  }, [accounts, form.investmentAccount, form.account]);

  const fromAcctObj = useMemo(() => {
    return (accounts || []).find(a => (a.name || '').toLowerCase() === (form.fromAccount || '').toLowerCase());
  }, [accounts, form.fromAccount]);

  const toAcctObj = useMemo(() => {
    return (accounts || []).find(a => (a.name || '').toLowerCase() === (form.toAccount || '').toLowerCase());
  }, [accounts, form.toAccount]);

  const accountList = useMemo(() => {
    const accts = (accounts || []).filter((a, i, arr) => arr.findIndex(b => (b.name || b) === (a.name || a)) === i);
    const groups = state.accountGroups || [];
    const result = [];
    for (const grp of groups) result.push(...accts.filter(a => (a.group || '') === grp).map(a => a.name || a).filter(Boolean));
    const inAnyGroup = new Set(result);
    result.push(...accts.filter(a => !inAnyGroup.has(a.name || a) && (a.name || a)).map(a => a.name || a));
    return result;
  }, [accounts, state.accountGroups]);

  const availCats = useMemo(() => {
    const wantType = form.type === 'Income' ? 'Income' : 'Expense';
    const catArr = state.categoriesArr || [];
    if (catArr.length > 0) return catArr.filter(c => (c.type || 'Expense') === wantType).map(c => c.name);
    return Object.entries(categories || {}).filter(([, d]) => (d?.type || 'Expense') === wantType).map(([n]) => n);
  }, [categories, state.categoriesArr, form.type]);

  const availSubs = useMemo(() =>
    (categories?.[form.category]?.subcategories || []).filter(s => s && s !== 'Default').sort(),
    [categories, form.category]);

  const instInfo = useMemo(() => isEdit ? parseInstalmentInfo(editTransaction?.Note) : null, [isEdit, editTransaction]);
  const linkedRule = useMemo(() => {
    if (!editTransaction?.recurring_rule_id) return null;
    return (state.recurringRules || []).find(r => r.id === editTransaction.recurring_rule_id) || null;
  }, [editTransaction, state.recurringRules]);
  const isInstalmentEdit = isEdit && (Boolean(instInfo) || linkedRule?.rule_type === 'instalment');

  const instalmentStats = useMemo(() => {
    if (!isInstalmentEdit) return null;
    return getInstalmentSeriesStats(editTransaction, state.transactions, form.amount);
  }, [isInstalmentEdit, editTransaction, state.transactions, form.amount]);

  const getRecentSubsForCategory = useCallback((cat) => {
    if (!cat) return [];
    const seen = new Set(), result = [];
    for (const t of [...transactions].sort((a, b) => (b.Date || '').localeCompare(a.Date || ''))) {
      if (t.Category === cat && t.Subcategory && t.Subcategory !== 'Default') {
        if (!seen.has(t.Subcategory)) {
          seen.add(t.Subcategory);
          result.push(t.Subcategory);
        }
      }
      if (result.length >= 4) break;
    }
    return result;
  }, [transactions]);

  const recentAccounts = useMemo(() => {
    const seen = new Set(), result = [];
    for (const t of [...transactions].sort((a, b) => (b.Date || '').localeCompare(a.Date || ''))) {
      const name = t.Account || t.FromAccount || '';
      if (name && !seen.has(name)) { seen.add(name); result.push(name); }
      if (result.length >= 5) break;
    }
    return result;
  }, [transactions]);

  const recentCats = useMemo(() => {
    const wantType = form.type === 'Income' ? 'income' : 'expense';
    const seen = new Set(), result = [];
    for (const t of [...transactions].sort((a, b) => (b.Date || '').localeCompare(a.Date || ''))) {
      const tp = (t['Income/Expense'] || '').toLowerCase();
      if (tp !== wantType) continue;
      const cat = t.Category || '';
      if (cat && cat !== 'Transfer' && !seen.has(cat)) { seen.add(cat); result.push(cat); }
      if (result.length >= 5) break;
    }
    return result;
  }, [transactions, form.type]);

  const recentSubs = useMemo(() => {
    if (!form.category) return [];
    const seen = new Set(), result = [];
    for (const t of [...transactions].sort((a, b) => (b.Date || '').localeCompare(a.Date || ''))) {
      if (t.Category === form.category) {
        const sub = t.Subcategory || '';
        if (sub && sub !== 'Default' && !seen.has(sub)) {
          seen.add(sub);
          result.push(sub);
        }
      }
      if (result.length >= 5) break;
    }
    return result;
  }, [transactions, form.category]);

  const openSplitCategoryPicker = useCallback((targetIdx) => {
    if (targetIdx < 0 || targetIdx >= splitsRef.current.length) return;
    const currentSplits = splitsRef.current;
    const targetSplit = currentSplits[targetIdx];

    splitCategoryRefs.current[targetIdx]?.focus();

    setPickerState({
      type: `split-cat-${targetIdx}`,
      label: `Select Category (Split #${targetIdx + 1})`,
      value: targetSplit?.category || '',
      items: availCats,
      recent: recentCats,
      onSelect: (v) => {
        const freshSubs = (categories?.[v]?.subcategories || []).filter(sub => sub && sub !== 'Default');
        const recSubs = getRecentSubsForCategory(v);
        setSplits(prev => prev.map((item, i) => i === targetIdx ? { ...item, category: v, subcategory: '' } : item));
        if (freshSubs.length > 0) {
          setTimeout(() => {
            let subSelected = false;
            setPickerState({
              type: `split-sub-${targetIdx}`,
              label: `Select Subcategory for ${v}`,
              value: '',
              items: freshSubs,
              recent: recSubs,
              onSelect: (subVal) => {
                subSelected = true;
                setSplits(prev => prev.map((item, i) => i === targetIdx ? { ...item, subcategory: subVal } : item));
                setPickerState(null);
                focusSplitAmount(targetIdx);
              },
              onClose: () => {
                setPickerState(null);
                if (!subSelected) {
                  focusSplitAmount(targetIdx);
                }
              }
            });
          }, 50);
        } else {
          setPickerState(null);
          focusSplitAmount(targetIdx);
        }
      },
      onClose: () => {
        setPickerState(null);
      }
    });
  }, [availCats, recentCats, categories, getRecentSubsForCategory, focusSplitAmount]);

  const openSplitSubcategoryPicker = useCallback((targetIdx) => {
    if (targetIdx < 0 || targetIdx >= splitsRef.current.length) return;
    const currentSplits = splitsRef.current;
    const targetSplit = currentSplits[targetIdx];
    if (!targetSplit?.category) return;
    const freshSubs = (categories?.[targetSplit.category]?.subcategories || []).filter(sub => sub && sub !== 'Default');
    const recSubs = getRecentSubsForCategory(targetSplit.category);
    if (freshSubs.length === 0) return;

    splitSubcatRefs.current[targetIdx]?.focus();

    let subSelected = false;
    setPickerState({
      type: `split-sub-${targetIdx}`,
      label: `Select Subcategory for ${targetSplit.category}`,
      value: targetSplit.subcategory || '',
      items: freshSubs,
      recent: recSubs,
      onSelect: (subVal) => {
        subSelected = true;
        setSplits(prev => prev.map((item, i) => i === targetIdx ? { ...item, subcategory: subVal } : item));
        setPickerState(null);
        focusSplitAmount(targetIdx);
      },
      onClose: () => {
        setPickerState(null);
        if (!subSelected) {
          focusSplitAmount(targetIdx);
        }
      }
    });
  }, [categories, getRecentSubsForCategory, focusSplitAmount]);

  const allAvailableTags = useMemo(() => {
    const seen = new Set();
    for (const t of transactions) {
      if (t.Tags) {
        const cleanUserTags = getUserFacingTags(t.Tags);
        cleanUserTags.forEach(tag => seen.add(tag));
      }
      const matches = ((t.Note || '') + ' ' + (t.Description || '')).match(/#[a-zA-Z0-9_\u0900-\u097F-]+/g);
      if (matches) {
        matches.forEach(m => {
          const clean = m.toLowerCase();
          if (!isSystemTag(clean)) seen.add(clean);
        });
      }
    }
    try {
      const custom = JSON.parse(state.settings?.customTags || '[]');
      if (Array.isArray(custom)) {
        custom.forEach(ct => {
          const clean = String(ct).trim().toLowerCase();
          if (clean && !isSystemTag(clean)) {
            seen.add(clean.startsWith('#') ? clean : `#${clean}`);
          }
        });
      }
    } catch { }

    const defaults = ['#tax', '#personal', '#family', '#trip', '#impulse', '#work', '#medical'];
    defaults.forEach(d => seen.add(d));
    return Array.from(seen).slice(0, 25);
  }, [transactions, state.settings?.customTags]);

  const handlePasteAndParseSMS = async (directText = '') => {
    let textToParse = directText;
    if (!textToParse) {
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          textToParse = await navigator.clipboard.readText();
        }
      } catch { /* clipboard read blocked */ }
    }
    if (!textToParse) {
      setSmsModal(true);
      return;
    }
    const parsed = parseBankSMS(textToParse, accountList, categories);
    if (parsed) {
      setForm(p => ({
        ...p,
        amount: parsed.amount || p.amount,
        type: parsed.type || p.type,
        account: parsed.account || p.account,
        category: parsed.category || p.category,
        note: parsed.note || p.note,
        date: parsed.date || p.date,
        time: parsed.time || p.time,
      }));
      setSmsFeedback(`⚡ Pre-filled ₹${parsed.amount} (${parsed.type}) from SMS!`);
      setTimeout(() => setSmsFeedback(''), 4000);
      setSmsModal(false);
      setSmsInputText('');
    } else {
      setSmsFeedback('Could not detect financial transaction in text.');
      setTimeout(() => setSmsFeedback(''), 4000);
    }
  };

  const handleImageUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const MAX_WIDTH = 1200;
        const MAX_HEIGHT = 1200;
        let width = img.width;
        let height = img.height;
        if (width > height) {
          if (width > MAX_WIDTH) {
            height *= MAX_WIDTH / width;
            width = MAX_WIDTH;
          }
        } else {
          if (height > MAX_HEIGHT) {
            width *= MAX_HEIGHT / height;
            height = MAX_HEIGHT;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        set('receipt_image', dataUrl);
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
  };

  const getRecentAndMostUsedNotes = (targetType = form.type, targetCategory = null) => {
    const isTargetXfer = targetType.toLowerCase().startsWith('transfer');
    const matchingTxns = transactions.filter(t => {
      const tType = (t['Income/Expense'] || 'Expense').toLowerCase();
      const typeMatch = isTargetXfer ? tType.startsWith('transfer') : tType === targetType.toLowerCase();
      if (!typeMatch) return false;
      if (targetCategory && t.Category && t.Category.toLowerCase() !== targetCategory.toLowerCase()) return false;
      return true;
    });

    // Compute frequencies of each note (stripped of instalment suffixes)
    const frequencies = {};
    for (const t of matchingTxns) {
      const note = stripInstalmentSuffix(t.Note || '').trim();
      if (!note) continue;
      frequencies[note] = (frequencies[note] || 0) + 1;
    }

    // 1. Most Used: Sort distinct notes by frequency descending
    const mostUsedNotes = Object.keys(frequencies)
      .sort((a, b) => frequencies[b] - frequencies[a])
      .slice(0, 6);

    // 2. Recent Used: Sort transactions by created_at descending (saved dates)
    const sortedByCreated = [...matchingTxns].sort((a, b) => {
      // Sort by created_at (DB saving timestamp)
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      if (Math.abs(tb - ta) > 2000) { // If difference is more than 2 seconds, trust created_at
        return tb - ta;
      }
      // Fallback to calendar date
      const da = (a.Date || '').split('/').reverse().join('-'); // Convert dd/mm/yyyy to yyyy-mm-dd
      const db = (b.Date || '').split('/').reverse().join('-');
      const dateCompare = db.localeCompare(da);
      if (dateCompare !== 0) return dateCompare;

      // Fallback to Time
      return (b.Time || '').localeCompare(a.Time || '');
    });

    const recentNotes = [];
    const seenRecent = new Set(mostUsedNotes); // Do not duplicate most used notes in recent notes
    for (const t of sortedByCreated) {
      const note = stripInstalmentSuffix(t.Note || '').trim();
      if (note && !seenRecent.has(note)) {
        seenRecent.add(note);
        recentNotes.push(note);
      }
      if (recentNotes.length >= 9) break;
    }

    const result = [];
    for (const note of mostUsedNotes) {
      result.push({ note, type: 'most_used' });
    }
    for (const note of recentNotes) {
      result.push({ note, type: 'recent' });
    }
    return result;
  };

  // State & Ref for Security Autocomplete and Note tracking
  const [secFocused, setSecFocused] = useState(false);
  const [secSugs, setSecSugs] = useState([]);
  const [selectedSecIdx, setSelectedSecIdx] = useState(-1);
  const noteUserEditedRef = useRef(Boolean(isEdit));
  const lastAutoNoteRef = useRef(isEdit ? cleanSecurityToNote(editTransaction?.Note || editTransaction?.note || '') : '');
  const lastEditedInvInputRef = useRef('quantity');

  // Extract distinct investment securities from transactions
  const investmentSecurities = useMemo(() => {
    const map = new Map();
    for (const t of transactions) {
      const sym = String(t.SecuritySymbol || t.security_symbol || '').trim();
      const note = stripInstalmentSuffix(t.Note || t.note || '').trim();
      const isin = String(t.SecurityISIN || t.security_isin || '').trim();
      const invType = String(t.InvestmentTransactionType || t.investment_transaction_type || '').trim();
      const isInv = Boolean(invType || isin || t.Brokerage || t.brokerage);

      const candidateKey = sym || (isInv ? note : '');
      if (!candidateKey) continue;

      const cleanDisplay = sym || note;
      // Strip technical scheme codes / plan suffixes for the clean Note
      let cleanNote = note;
      if (!cleanNote || cleanNote.includes('- Regular Plan') || cleanNote.includes('- Direct Plan') || /^[0-9A-Za-z]+[-_]/.test(cleanNote)) {
        cleanNote = cleanSecurityToNote(sym || note);
      }

      if (!map.has(candidateKey.toLowerCase())) {
        map.set(candidateKey.toLowerCase(), {
          symbol: cleanDisplay,
          note: cleanNote || cleanDisplay,
          count: 1,
          date: t.Date || ''
        });
      } else {
        const item = map.get(candidateKey.toLowerCase());
        item.count += 1;
        if (!item.note && cleanNote) item.note = cleanNote;
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [transactions]);

  // Clean canonical security name into short human-readable Note
  function cleanSecurityToNote(securityStr) {
    if (!securityStr) return '';
    let s = String(securityStr).trim();
    // Strip leading technical code prefix (e.g. "127LTGPG-", "166TPDGG-", "119ETTSD-")
    s = s.replace(/^[0-9A-Za-z]+[-_]\s*/, '');
    // Strip common technical fund suffixes
    s = s.replace(/\s*-\s*(Direct|Regular)\s+Plan.*$/i, '');
    s = s.replace(/\s*\((Non Demat|Demat)\)/gi, '');
    s = s.replace(/\s*-\s*Growth.*$/i, '');
    s = s.replace(/\s+Growth(\s+Plan)?/gi, '');
    // Clean trailing punctuation / whitespace
    s = s.replace(/[\s\-_]+$/, '').trim();
    return s;
  }

  const platformChargesSubtotal = useMemo(() => {
    const sum = (parseFloat(form.brokerageCharges) || 0) +
      (parseFloat(form.dpCharges) || 0);
    return Math.round(sum * 100) / 100;
  }, [form.brokerageCharges, form.dpCharges]);

  const govtChargesSubtotal = useMemo(() => {
    const sum = (parseFloat(form.sttCharges) || 0) +
      (parseFloat(form.exchangeCharges) || 0) +
      (parseFloat(form.sebiCharges) || 0) +
      (parseFloat(form.stampDutyCharges) || 0) +
      (parseFloat(form.cdslCharges) || 0) +
      (parseFloat(form.gstCharges) || 0) +
      (parseFloat(form.otherCharges) || 0);
    return Math.round(sum * 100) / 100;
  }, [form.sttCharges, form.exchangeCharges, form.sebiCharges, form.stampDutyCharges, form.cdslCharges, form.gstCharges, form.otherCharges]);

  const totalCharges = useMemo(() => {
    const sum = (parseFloat(form.brokerageCharges) || 0) +
      (parseFloat(form.exchangeCharges) || 0) +
      (parseFloat(form.sttCharges) || 0) +
      (parseFloat(form.sebiCharges) || 0) +
      (parseFloat(form.stampDutyCharges) || 0) +
      (parseFloat(form.gstCharges) || 0) +
      (parseFloat(form.dpCharges) || 0) +
      (parseFloat(form.cdslCharges) || 0) +
      (parseFloat(form.otherCharges) || 0);
    return Math.round(sum * 100) / 100;
  }, [form.brokerageCharges, form.exchangeCharges, form.sttCharges, form.sebiCharges, form.stampDutyCharges, form.gstCharges, form.dpCharges, form.cdslCharges, form.otherCharges]);

  // Unified Settlement calculation
  const computedSettlement = useMemo(() => {
    const invType = (form.investmentTransactionType || 'BUY').toUpperCase();
    const tradeVal = parseFloat(form.tradeValue || form.amount) || 0;
    const mode = (form.settlementMode || 'ACTUAL').toUpperCase();
    const hasActual = form.actualAmount !== undefined && form.actualAmount !== null && form.actualAmount !== '' && !isNaN(parseFloat(form.actualAmount));
    const actualAmt = hasActual ? parseFloat(form.actualAmount) : null;

    let charges = 0;
    let costBasis = parseFloat(form.costBasis) || 0;
    let netProceeds = tradeVal;
    let realizedPnl = parseFloat(form.realizedPnl) || 0;

    if (mode === 'ACTUAL') {
      if (invType === 'BUY') {
        if (hasActual) {
          charges = Math.max(0, Math.round((actualAmt - tradeVal) * 100) / 100);
          costBasis = actualAmt;
        } else {
          charges = 0;
          costBasis = tradeVal;
        }
      } else if (invType === 'SELL') {
        if (hasActual) {
          charges = Math.max(0, Math.round((tradeVal - actualAmt) * 100) / 100);
          netProceeds = actualAmt;
        } else {
          charges = 0;
          netProceeds = tradeVal;
        }
        const cb = parseFloat(form.costBasis);
        if (!isNaN(cb)) {
          realizedPnl = Math.round((netProceeds - cb) * 100) / 100;
        }
      }
    } else {
      // BREAKDOWN mode
      charges = totalCharges;
      if (invType === 'BUY') {
        costBasis = Math.round((tradeVal + totalCharges) * 100) / 100;
      } else if (invType === 'SELL') {
        netProceeds = Math.round((tradeVal - totalCharges) * 100) / 100;
        const cb = parseFloat(form.costBasis);
        if (!isNaN(cb)) {
          realizedPnl = Math.round((netProceeds - cb) * 100) / 100;
        }
      }
    }

    return {
      mode,
      invType,
      tradeVal,
      hasActual,
      actualAmt,
      charges,
      costBasis,
      netProceeds,
      realizedPnl
    };
  }, [form.settlementMode, form.investmentTransactionType, form.tradeValue, form.amount, form.actualAmount, form.costBasis, form.realizedPnl, totalCharges]);

  const getRuleBreakdown = (baseForm, overrideTradeVal) => {
    const invType = (baseForm.investmentTransactionType || 'BUY').toUpperCase();
    const tradeVal = overrideTradeVal !== undefined ? parseFloat(overrideTradeVal) || 0 : (parseFloat(baseForm.tradeValue || baseForm.amount) || 0);
    return calculateGrowwCharges({
      invType,
      tradeVal,
      securitySymbol: baseForm.securitySymbol,
      securityISIN: baseForm.securityISIN,
      investmentAccount: baseForm.investmentAccount || baseForm.account || '',
      exchange: baseForm.exchange || 'NSE',
      date: baseForm.date,
      existingTransactions: transactions,
      currentTransactionId: editTransaction?.id || editTransaction?._id,
      owner: baseForm.owner || ''
    });
  };

  const handleSettlementModeChange = (newMode) => {
    setForm(prev => {
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const tradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
      if (newMode === 'BREAKDOWN') {
        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
          (parseFloat(prev.exchangeCharges) || 0) +
          (parseFloat(prev.sttCharges) || 0) +
          (parseFloat(prev.sebiCharges) || 0) +
          (parseFloat(prev.stampDutyCharges) || 0) +
          (parseFloat(prev.gstCharges) || 0) +
          (parseFloat(prev.dpCharges) || 0) +
          (parseFloat(prev.cdslCharges) || 0) +
          (parseFloat(prev.otherCharges) || 0);

        let nextCostBasis = prev.costBasis;
        let nextRealizedPnl = prev.realizedPnl;
        if (invType === 'BUY') {
          nextCostBasis = roundNum(tradeVal + sumExistingCharges, 2);
        } else {
          const netProc = tradeVal - sumExistingCharges;
          const cb = parseFloat(prev.costBasis);
          if (!isNaN(cb)) {
            nextRealizedPnl = roundNum(netProc - cb, 2);
          }
        }
        return {
          ...prev,
          settlementMode: 'BREAKDOWN',
          costBasis: nextCostBasis,
          realizedPnl: nextRealizedPnl
        };
      } else {
        // Switching to ACTUAL
        const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
        const actualAmt = hasActual ? parseFloat(prev.actualAmount) : tradeVal;
        let nextCostBasis = prev.costBasis;
        let nextRealizedPnl = prev.realizedPnl;
        if (invType === 'BUY') {
          nextCostBasis = roundNum(actualAmt, 2);
        } else {
          const cb = parseFloat(prev.costBasis);
          if (!isNaN(cb)) {
            nextRealizedPnl = roundNum(actualAmt - cb, 2);
          }
        }
        return {
          ...prev,
          settlementMode: 'ACTUAL',
          costBasis: nextCostBasis,
          realizedPnl: nextRealizedPnl
        };
      }
    });
  };

  const handleRecalculateCharges = () => {
    setForm(prev => {
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const tradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
      const brk = getRuleBreakdown(prev);

      let nextCostBasis = prev.costBasis;
      let nextRealizedPnl = prev.realizedPnl;
      if (invType === 'BUY') {
        nextCostBasis = roundNum(tradeVal + brk.totalCharges, 2);
      } else {
        const netProc = tradeVal - brk.totalCharges;
        const cb = parseFloat(prev.costBasis);
        if (!isNaN(cb)) {
          nextRealizedPnl = roundNum(netProc - cb, 2);
        }
      }

      return {
        ...prev,
        brokerageCharges: String(brk.brokerageCharges || '0'),
        exchangeCharges: String(brk.exchangeCharges || '0'),
        sttCharges: String(brk.sttCharges || '0'),
        sebiCharges: String(brk.sebiCharges || '0'),
        stampDutyCharges: String(brk.stampDutyCharges || '0'),
        gstCharges: String(brk.gstCharges ?? '0'),
        dpCharges: String(brk.dpCharges ?? '0'),
        cdslCharges: String(brk.cdslCharges ?? '0'),
        otherCharges: String(brk.otherCharges ?? '0'),
        costBasis: nextCostBasis,
        realizedPnl: nextRealizedPnl
      };
    });
  };

  const handleOwnerChange = (newOwner) => {
    setForm(prev => {
      const isExternal = newOwner === 'External' || newOwner === 'EXTERNAL' || newOwner === 'Father' || newOwner === 'FATHER_EXTERNAL';
      const canonicalOwner = isExternal ? 'External' : 'Myself';
      const folioRes = resolveKnownFolioAndMode({
        owner: canonicalOwner,
        platform: prev.subAccount,
        isin: prev.securityISIN,
        security: prev.securitySymbol,
        transactions
      });

      return {
        ...prev,
        owner: canonicalOwner,
        folio: folioRes.folio || (folioRes.isResolved ? folioRes.folio : ''),
        holdingMode: folioRes.holdingMode || prev.holdingMode,
        fundingAccount: isExternal ? '' : prev.fundingAccount,
        settlementAccount: isExternal ? '' : prev.settlementAccount,
      };
    });
  };

  const isInvestmentSell = form.type === 'Investment' && (form.investmentTransactionType || 'BUY') === 'SELL';

  const isMutualFundSelected = useMemo(() => {
    const isin = String(form.securityISIN || '').trim().toUpperCase();
    if (isin.startsWith('INF')) return true;
    const acct = String(form.investmentAccount || form.account || '').toLowerCase();
    if (acct.includes('mutual') || /\bmf\b/.test(acct) || acct.includes('elss')) return true;
    return Boolean(form.folio && String(form.folio).trim());
  }, [form.securityISIN, form.investmentAccount, form.account, form.folio]);

  const availableSellHoldings = useMemo(() => {
    if (!isInvestmentSell) return [];
    return getAvailableHoldingsForAccount(
      transactions,
      form.investmentAccount || form.account || '',
      form.subAccount || ''
    ).map(h => ({
      symbol: h.securitySymbol,
      displayName: h.securityDisplayName || h.securitySymbol,
      isin: h.securityISIN || '',
      assetType: h.securityISIN?.startsWith('INF') ? 'MF' : 'EQUITY',
      availableQuantity: h.availableQuantity,
      averageAcquisitionCost: h.averageAcquisitionCost,
      remainingCostBasis: h.remainingCostBasis
    }));
  }, [isInvestmentSell, transactions, form.investmentAccount, form.account, form.subAccount]);

  const fifoSellPreview = useMemo(() => {
    if (!isInvestmentSell) return null;
    if (!form.securitySymbol && !form.securityISIN) return null;
    return previewFifoSell({
      transactions,
      investmentAccount: form.investmentAccount || form.account || '',
      subAccount: form.subAccount || '',
      securitySymbol: form.securitySymbol || '',
      securityDisplayName: form.securityDisplayName || '',
      securityISIN: form.securityISIN || '',
      ownershipTag: (form.owner === 'External' || form.owner === 'EXTERNAL') ? 'EXTERNAL' : 'PERSONAL',
      folioNumber: form.folio || '',
      asOfDate: form.date ? inputToStorage(form.date) : null,
      sellQuantity: parseFloat(form.quantity) || 0,
      sellUnitPrice: parseFloat(form.unitPrice) || 0,
      sellTradeValue: parseFloat(form.tradeValue || form.amount) || 0,
      sellCharges: totalCharges,
      settlementMode: form.settlementMode || 'BREAKDOWN',
      actualAmount: parseFloat(form.actualAmount) || 0,
      excludeSellId: isEdit ? (editTransaction?._id || editTransaction?.id || editTransaction?.ID) : null
    });
  }, [
    isInvestmentSell, transactions, form.investmentAccount, form.account, form.subAccount,
    form.securitySymbol, form.securityDisplayName, form.securityISIN, form.owner, form.folio,
    form.date, form.quantity, form.unitPrice, form.tradeValue, form.amount, totalCharges,
    form.settlementMode, form.actualAmount, isEdit, editTransaction
  ]);

  const isAllQuantitySelected = Boolean(
    isInvestmentSell &&
    fifoSellPreview?.availableQuantityBeforeSale > 0 &&
    (allQtySelected || (
      form.quantity !== '' &&
      Math.abs((parseFloat(form.quantity) || 0) - fifoSellPreview.availableQuantityBeforeSale) <= 1e-8
    ))
  );

  const isInvestmentQtyInvalid = form.type === 'Investment' && (
    !(parseFloat(form.quantity) > 0) ||
    (isInvestmentSell && fifoSellPreview?.error === 'INSUFFICIENT_HOLDINGS')
  );

  const handleSecurityChange = (v) => {
    setSelectedSecIdx(-1);
    setForm(prev => {
      const isAutoEligible = !noteUserEditedRef.current ||
        !prev.note ||
        !prev.note.trim() ||
        prev.note === lastAutoNoteRef.current ||
        prev.note === cleanSecurityToNote(prev.securitySymbol) ||
        prev.note === prev.securityDisplayName;

      const cleanNote = cleanSecurityToNote(v);
      const nextNote = isAutoEligible ? cleanNote : prev.note;
      if (isAutoEligible) {
        lastAutoNoteRef.current = cleanNote;
      }

      const resolved = resolveSecurity(v);
      const isinVal = resolved.isResolved && resolved.isin ? resolved.isin : prev.securityISIN;
      const folioRes = resolveKnownFolioAndMode({
        owner: prev.owner || 'Myself',
        platform: prev.subAccount,
        isin: isinVal,
        security: v,
        transactions
      });

      return {
        ...prev,
        securitySymbol: v,
        securityDisplayName: cleanNote || v,
        securityISIN: isinVal,
        folio: folioRes.folio || prev.folio,
        holdingMode: folioRes.holdingMode || prev.holdingMode,
        note: nextNote
      };
    });
    if (errors.securitySymbol) setErrors(p => ({ ...p, securitySymbol: '' }));
    if (isInvestmentSell) {
      const q = v.trim().toLowerCase();
      const filtered = availableSellHoldings.filter(h =>
        !q ||
        h.symbol.toLowerCase().includes(q) ||
        h.displayName.toLowerCase().includes(q) ||
        (h.isin && h.isin.toLowerCase().includes(q))
      );
      setSecSugs(filtered);
    } else if (v.trim().length > 0) {
      const sugs = searchSecurities(v, investmentSecurities);
      setSecSugs(sugs);
    } else {
      setSecSugs([]);
    }
  };

  const handleSelectSecurity = (item) => {
    const resolved = resolveSecurity(item);
    const cleanDisplayName = resolved.displayName || item.displayName || item.note || cleanSecurityToNote(item.symbol) || item.symbol;
    const canonicalSymbol = resolved.symbol || item.symbol || '';
    const canonicalISIN = resolved.isin || item.isin || '';

    setForm(prev => {
      const isAutoEligible = !noteUserEditedRef.current ||
        !prev.note ||
        !prev.note.trim() ||
        prev.note === lastAutoNoteRef.current ||
        prev.note === cleanSecurityToNote(prev.securitySymbol) ||
        prev.note === prev.securityDisplayName;

      const nextNote = isAutoEligible ? cleanDisplayName : prev.note;
      if (isAutoEligible) {
        lastAutoNoteRef.current = cleanDisplayName;
      }

      const folioRes = resolveKnownFolioAndMode({
        owner: prev.owner || 'Myself',
        platform: prev.subAccount,
        isin: canonicalISIN,
        security: cleanDisplayName || canonicalSymbol,
        transactions
      });

      const nextForm = {
        ...prev,
        securitySymbol: cleanDisplayName || canonicalSymbol,
        securityDisplayName: cleanDisplayName,
        securityISIN: canonicalISIN,
        folio: folioRes.folio || prev.folio,
        holdingMode: folioRes.holdingMode || prev.holdingMode,
        note: nextNote
      };

      return nextForm;
    });
    setSecSugs([]);
    setSecFocused(false);
    goNextEmpty({ key: 'securitySymbol', val: cleanDisplayName || canonicalSymbol });
  };

  const roundNum = (n, maxDec = 2) => {
    if (isNaN(n) || n === null || n === '') return '';
    const factor = Math.pow(10, maxDec);
    return String(Math.round((Number(n) + Number.EPSILON) * factor) / factor);
  };

  const calcPnl = (tradeValStr, costBasisStr, chargesVal = totalCharges) => {
    if (tradeValStr === '' || tradeValStr === null || tradeValStr === undefined) return '';
    if (costBasisStr === '' || costBasisStr === null || costBasisStr === undefined) return '';
    const v = parseFloat(tradeValStr);
    const cb = parseFloat(costBasisStr);
    const ch = parseFloat(chargesVal) || 0;
    if (!isNaN(v) && !isNaN(cb)) {
      const netProceeds = v - ch;
      return roundNum(netProceeds - cb, 2);
    }
    return '';
  };

  const handleActualAmountChange = (val) => {
    const cleaned = cleanNumericInput(val);
    setForm(prev => {
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const tradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
      const actualAmt = parseFloat(cleaned);
      const hasActual = cleaned !== '' && !isNaN(actualAmt);

      let nextCostBasis = prev.costBasis;
      let nextRealizedPnl = prev.realizedPnl;

      if (invType === 'BUY') {
        if (hasActual) {
          nextCostBasis = roundNum(actualAmt, 2);
        } else {
          nextCostBasis = roundNum(tradeVal, 2);
        }
      } else if (invType === 'SELL') {
        const cb = parseFloat(prev.costBasis);
        if (!isNaN(cb)) {
          const netProc = hasActual ? actualAmt : tradeVal;
          nextRealizedPnl = roundNum(netProc - cb, 2);
        }
      }

      return {
        ...prev,
        actualAmount: cleaned,
        costBasis: nextCostBasis,
        realizedPnl: nextRealizedPnl
      };
    });
  };

  // Automatic debounced charge estimation when inputs change (unless manually overridden)
  useEffect(() => {
    if (isEdit) return;
    if (form.type !== 'Investment') return;
    if ((form.settlementMode || 'BREAKDOWN').toUpperCase() !== 'BREAKDOWN') return;
    if (chargesManuallyEdited) return;

    const tradeValNum = parseFloat(form.tradeValue || form.amount) || 0;
    if (tradeValNum <= 0) return;

    const timer = setTimeout(() => {
      setForm(prev => {
        if ((prev.settlementMode || 'BREAKDOWN').toUpperCase() !== 'BREAKDOWN') return prev;
        const brk = getRuleBreakdown(prev, tradeValNum);
        const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
        const nextCostBasis = invType === 'BUY' ? roundNum(tradeValNum + brk.totalCharges, 2) : prev.costBasis;
        return {
          ...prev,
          brokerageCharges: brk.brokerageCharges > 0 ? String(brk.brokerageCharges) : '',
          exchangeCharges: brk.exchangeCharges > 0 ? String(brk.exchangeCharges) : '',
          sttCharges: brk.sttCharges > 0 ? String(brk.sttCharges) : '',
          sebiCharges: brk.sebiCharges > 0 ? String(brk.sebiCharges) : '',
          stampDutyCharges: brk.stampDutyCharges > 0 ? String(brk.stampDutyCharges) : '',
          gstCharges: brk.gstCharges > 0 ? String(brk.gstCharges) : '',
          dpCharges: brk.dpCharges > 0 ? String(brk.dpCharges) : '',
          cdslCharges: brk.cdslCharges > 0 ? String(brk.cdslCharges) : '',
          otherCharges: brk.otherCharges > 0 ? String(brk.otherCharges) : '',
          costBasis: nextCostBasis
        };
      });
    }, 150);

    return () => clearTimeout(timer);
  }, [
    isEdit, chargesManuallyEdited, form.type, form.settlementMode, form.investmentTransactionType,
    form.quantity, form.unitPrice, form.tradeValue, form.amount,
    form.investmentAccount, form.account, form.subAccount, form.exchange,
    form.holdingMode, form.securitySymbol, form.securityISIN, form.owner, form.date
  ]);

  const handleRestoreAutoCharges = () => {
    setChargesManuallyEdited(false);
    handleRecalculateCharges();
  };

  const handleChargeChange = (field, val) => {
    setChargesManuallyEdited(true);
    const cleaned = cleanNumericInput(val);
    setForm(prev => {
      const nextForm = { ...prev, [field]: cleaned };
      const invType = (nextForm.investmentTransactionType || 'BUY').toUpperCase();
      const tradeVal = parseFloat(nextForm.tradeValue || nextForm.amount) || 0;

      const totCharges = (parseFloat(nextForm.brokerageCharges) || 0) +
        (parseFloat(nextForm.exchangeCharges) || 0) +
        (parseFloat(nextForm.sttCharges) || 0) +
        (parseFloat(nextForm.sebiCharges) || 0) +
        (parseFloat(nextForm.stampDutyCharges) || 0) +
        (parseFloat(nextForm.gstCharges) || 0) +
        (parseFloat(nextForm.dpCharges) || 0) +
        (parseFloat(nextForm.cdslCharges) || 0) +
        (parseFloat(nextForm.otherCharges) || 0);

      let nextCostBasis = nextForm.costBasis;
      let nextRealizedPnl = nextForm.realizedPnl;

      const mode = (nextForm.settlementMode || 'ACTUAL').toUpperCase();
      const hasActual = nextForm.actualAmount !== undefined && nextForm.actualAmount !== null && nextForm.actualAmount !== '' && !isNaN(parseFloat(nextForm.actualAmount));

      if (mode === 'BREAKDOWN') {
        if (invType === 'BUY') {
          if (tradeVal > 0) {
            nextCostBasis = roundNum(tradeVal + totCharges, 2);
          }
        } else if (invType === 'SELL') {
          const cb = parseFloat(nextForm.costBasis);
          if (!isNaN(cb) && tradeVal > 0) {
            const netProceeds = tradeVal - totCharges;
            nextRealizedPnl = roundNum(netProceeds - cb, 2);
          }
        }
      } else {
        if (invType === 'BUY') {
          if (hasActual) {
            nextCostBasis = roundNum(parseFloat(nextForm.actualAmount), 2);
          } else if (tradeVal > 0) {
            nextCostBasis = roundNum(tradeVal, 2);
          }
        } else if (invType === 'SELL') {
          const cb = parseFloat(nextForm.costBasis);
          if (!isNaN(cb) && tradeVal > 0) {
            const netProceeds = hasActual ? parseFloat(nextForm.actualAmount) : tradeVal;
            nextRealizedPnl = roundNum(netProceeds - cb, 2);
          }
        }
      }

      return {
        ...nextForm,
        costBasis: nextCostBasis,
        realizedPnl: nextRealizedPnl
      };
    });
  };

  // Controlled 2-of-3 calculation model for Units, Price, Trade Value & SELL Realized P&L
  const handleUnitsChange = (val, fromAllChip = false) => {
    setAllQtySelected(fromAllChip);
    const cleaned = cleanNumericInput(val);
    lastEditedInvInputRef.current = 'quantity';
    setForm(prev => {
      const q = parseFloat(cleaned);
      const p = parseFloat(prev.unitPrice);
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();

      let nextTradeVal = prev.tradeValue;

      // Rule: Editing Units only derives Trade Value if BOTH Units and NAV are valid positive numbers.
      // Editing Units NEVER mutates NAV.
      if (!isNaN(q) && q > 0 && !isNaN(p) && p > 0) {
        nextTradeVal = roundNum(q * p, 2);
      }

      const tradeValNum = parseFloat(nextTradeVal) || 0;

      if (mode === 'BREAKDOWN') {
        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
          (parseFloat(prev.exchangeCharges) || 0) +
          (parseFloat(prev.sttCharges) || 0) +
          (parseFloat(prev.sebiCharges) || 0) +
          (parseFloat(prev.stampDutyCharges) || 0) +
          (parseFloat(prev.gstCharges) || 0) +
          (parseFloat(prev.dpCharges) || 0) +
          (parseFloat(prev.cdslCharges) || 0) +
          (parseFloat(prev.otherCharges) || 0);

        let nextCostBasis = prev.costBasis;
        let nextPnl = prev.realizedPnl;
        if (invType === 'BUY') {
          nextCostBasis = roundNum(tradeValNum + sumExistingCharges, 2);
        } else if (invType === 'SELL') {
          const netProc = tradeValNum - sumExistingCharges;
          const cb = parseFloat(prev.costBasis);
          if (!isNaN(cb)) {
            nextPnl = roundNum(netProc - cb, 2);
          }
        }
        return {
          ...prev,
          quantity: cleaned,
          tradeValue: nextTradeVal,
          amount: nextTradeVal,
          costBasis: nextCostBasis,
          realizedPnl: nextPnl
        };
      }

      // ACTUAL Mode
      const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
      let nextCostBasis = prev.costBasis;
      let nextPnl = prev.realizedPnl;

      if (invType === 'BUY') {
        if (hasActual) {
          nextCostBasis = roundNum(parseFloat(prev.actualAmount), 2);
        } else if (tradeValNum > 0) {
          nextCostBasis = roundNum(tradeValNum, 2);
        }
      } else if (invType === 'SELL') {
        const netProc = hasActual ? parseFloat(prev.actualAmount) : tradeValNum;
        const cb = parseFloat(prev.costBasis);
        if (!isNaN(cb) && !isNaN(netProc)) {
          nextPnl = roundNum(netProc - cb, 2);
        }
      }

      return {
        ...prev,
        quantity: cleaned,
        tradeValue: nextTradeVal,
        amount: nextTradeVal,
        costBasis: nextCostBasis,
        realizedPnl: nextPnl
      };
    });
    if (errors.quantity) setErrors(p => ({ ...p, quantity: '' }));
  };

  const handlePriceChange = (val) => {
    const cleaned = cleanNumericInput(val);
    lastEditedInvInputRef.current = 'unitPrice';
    setForm(prev => {
      const p = parseFloat(cleaned);
      const q = parseFloat(prev.quantity);
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();

      let nextTradeVal = prev.tradeValue;

      // Rule: Editing NAV only derives Trade Value if BOTH Units and NAV are valid positive numbers.
      // Editing NAV NEVER mutates Units.
      if (!isNaN(p) && p > 0 && !isNaN(q) && q > 0) {
        nextTradeVal = roundNum(q * p, 2);
      }

      const tradeValNum = parseFloat(nextTradeVal) || 0;

      if (mode === 'BREAKDOWN') {
        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
          (parseFloat(prev.exchangeCharges) || 0) +
          (parseFloat(prev.sttCharges) || 0) +
          (parseFloat(prev.sebiCharges) || 0) +
          (parseFloat(prev.stampDutyCharges) || 0) +
          (parseFloat(prev.gstCharges) || 0) +
          (parseFloat(prev.dpCharges) || 0) +
          (parseFloat(prev.cdslCharges) || 0) +
          (parseFloat(prev.otherCharges) || 0);

        let nextCostBasis = prev.costBasis;
        let nextPnl = prev.realizedPnl;
        if (invType === 'BUY') {
          nextCostBasis = roundNum(tradeValNum + sumExistingCharges, 2);
        } else if (invType === 'SELL') {
          const netProc = tradeValNum - sumExistingCharges;
          const cb = parseFloat(prev.costBasis);
          if (!isNaN(cb)) {
            nextPnl = roundNum(netProc - cb, 2);
          }
        }
        return {
          ...prev,
          unitPrice: cleaned,
          tradeValue: nextTradeVal,
          amount: nextTradeVal,
          costBasis: nextCostBasis,
          realizedPnl: nextPnl
        };
      }

      // ACTUAL Mode
      const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
      let nextCostBasis = prev.costBasis;
      let nextPnl = prev.realizedPnl;

      if (invType === 'BUY') {
        if (hasActual) {
          nextCostBasis = roundNum(parseFloat(prev.actualAmount), 2);
        } else if (tradeValNum > 0) {
          nextCostBasis = roundNum(tradeValNum, 2);
        }
      } else if (invType === 'SELL') {
        const netProc = hasActual ? parseFloat(prev.actualAmount) : tradeValNum;
        const cb = parseFloat(prev.costBasis);
        if (!isNaN(cb) && !isNaN(netProc)) {
          nextPnl = roundNum(netProc - cb, 2);
        }
      }

      return {
        ...prev,
        unitPrice: cleaned,
        tradeValue: nextTradeVal,
        amount: nextTradeVal,
        costBasis: nextCostBasis,
        realizedPnl: nextPnl
      };
    });
    if (errors.unitPrice) setErrors(p => ({ ...p, unitPrice: '' }));
  };

  const handleTradeValueChange = (val) => {
    const cleaned = cleanNumericInput(val);
    setForm(prev => {
      const v = parseFloat(cleaned);
      const q = parseFloat(prev.quantity);
      const p = parseFloat(prev.unitPrice);
      const invType = (prev.investmentTransactionType || 'BUY').toUpperCase();
      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();

      let nextUnitPrice = prev.unitPrice;
      let nextQuantity = prev.quantity;

      // Rule: Editing Trade Value derives either NAV or Units only when Trade Value is a valid positive number.
      if (!isNaN(v) && v > 0) {
        if (!isNaN(q) && q > 0) {
          nextUnitPrice = roundNum(v / q, 4);
        } else if (!isNaN(p) && p > 0) {
          nextQuantity = roundNum(v / p, 3);
        }
      }

      const tradeValNum = !isNaN(v) ? v : 0;

      if (mode === 'BREAKDOWN') {
        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
          (parseFloat(prev.exchangeCharges) || 0) +
          (parseFloat(prev.sttCharges) || 0) +
          (parseFloat(prev.sebiCharges) || 0) +
          (parseFloat(prev.stampDutyCharges) || 0) +
          (parseFloat(prev.gstCharges) || 0) +
          (parseFloat(prev.dpCharges) || 0) +
          (parseFloat(prev.cdslCharges) || 0) +
          (parseFloat(prev.otherCharges) || 0);

        let nextCostBasis = prev.costBasis;
        let nextPnl = prev.realizedPnl;
        if (invType === 'BUY') {
          nextCostBasis = roundNum(tradeValNum + sumExistingCharges, 2);
        } else if (invType === 'SELL') {
          const netProc = tradeValNum - sumExistingCharges;
          const cb = parseFloat(prev.costBasis);
          if (!isNaN(cb)) {
            nextPnl = roundNum(netProc - cb, 2);
          }
        }
        return {
          ...prev,
          tradeValue: cleaned,
          amount: cleaned,
          unitPrice: nextUnitPrice,
          quantity: nextQuantity,
          costBasis: nextCostBasis,
          realizedPnl: nextPnl
        };
      }

      // ACTUAL Mode
      const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
      let nextCostBasis = prev.costBasis;
      let nextPnl = prev.realizedPnl;

      if (invType === 'BUY') {
        if (hasActual) {
          nextCostBasis = roundNum(parseFloat(prev.actualAmount), 2);
        } else if (!isNaN(v) && v > 0) {
          nextCostBasis = roundNum(v, 2);
        }
      } else if (invType === 'SELL') {
        const netProc = hasActual ? parseFloat(prev.actualAmount) : tradeValNum;
        const cb = parseFloat(prev.costBasis);
        if (!isNaN(cb) && !isNaN(netProc)) {
          nextPnl = roundNum(netProc - cb, 2);
        }
      }

      return {
        ...prev,
        tradeValue: cleaned,
        amount: cleaned,
        unitPrice: nextUnitPrice,
        quantity: nextQuantity,
        costBasis: nextCostBasis,
        realizedPnl: nextPnl
      };
    });
    if (errors.tradeValue) setErrors(p => ({ ...p, tradeValue: '' }));
    if (errors.amount) setErrors(p => ({ ...p, amount: '' }));
  };

  const handleCostBasisChange = (val) => {
    const cleaned = cleanNumericInput(val);
    setForm(prev => {
      const currentTradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();
      const totCharges = (parseFloat(prev.brokerageCharges) || 0) +
        (parseFloat(prev.exchangeCharges) || 0) +
        (parseFloat(prev.sttCharges) || 0) +
        (parseFloat(prev.sebiCharges) || 0) +
        (parseFloat(prev.stampDutyCharges) || 0) +
        (parseFloat(prev.gstCharges) || 0) +
        (parseFloat(prev.dpCharges) || 0) +
        (parseFloat(prev.cdslCharges) || 0) +
        (parseFloat(prev.otherCharges) || 0);
      const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
      const netProc = mode === 'ACTUAL'
        ? (hasActual ? parseFloat(prev.actualAmount) : currentTradeVal)
        : (currentTradeVal - totCharges);
      const cb = parseFloat(cleaned);
      const nextPnl = (!isNaN(cb) && !isNaN(netProc)) ? roundNum(netProc - cb, 2) : '';

      return {
        ...prev,
        costBasis: cleaned,
        realizedPnl: nextPnl
      };
    });
    if (errors.costBasis) setErrors(p => ({ ...p, costBasis: '' }));
  };

  const handleNoteChange = (v) => {
    setSelectedNoteIdx(-1);
    if (isInvMode) {
      if (v !== lastAutoNoteRef.current) {
        noteUserEditedRef.current = true;
      }
    } else {
      noteUserEditedRef.current = true;
    }
    set('note', v);
    const norm = normalizeSuggestionQuery(v);
    if (norm.length > 0) {
      const q = norm.toLowerCase(), seen = new Set();
      if (isInvMode) {
        const sugs = investmentSecurities
          .map(s => s.note || cleanSecurityToNote(s.symbol) || s.symbol)
          .filter(n => {
            if (!n || seen.has(n.toLowerCase()) || !n.toLowerCase().includes(q)) return false;
            seen.add(n.toLowerCase());
            return true;
          }).slice(0, 10);
        setNoteSugs(sugs);
      } else {
        const matchedTxns = transactions.filter(t => {
          const isTargetXfer = form.type.toLowerCase().startsWith('transfer');
          const tType = (t['Income/Expense'] || 'Expense').toLowerCase();
          if (isTargetXfer) return tType.startsWith('transfer');
          return tType === form.type.toLowerCase();
        });
        const sugs = matchedTxns.map(t => stripInstalmentSuffix(t.Note || '')).filter(n => {
          if (!n || seen.has(n.toLowerCase()) || !n.toLowerCase().includes(q)) return false;
          seen.add(n.toLowerCase());
          return true;
        }).slice(0, 15);
        setNoteSugs(sugs);
      }
    } else {
      setNoteSugs([]);
    }
  };

  const handleNoteFocus = () => {
    setSelectedNoteIdx(-1);
    setPickerState(null);
    setNoteFocused(true);
    // Never show suggestions on empty Note field; do NOT mark as manually edited
    const norm = normalizeSuggestionQuery(form.note);
    if (norm.length > 0) {
      const q = norm.toLowerCase(), seen = new Set();
      if (isInvMode) {
        const sugs = investmentSecurities
          .map(s => s.note || cleanSecurityToNote(s.symbol) || s.symbol)
          .filter(n => {
            if (!n || seen.has(n.toLowerCase()) || !n.toLowerCase().includes(q)) return false;
            seen.add(n.toLowerCase());
            return true;
          }).slice(0, 10);
        setNoteSugs(sugs);
      } else {
        const matchedTxns = transactions.filter(t => {
          const isTargetXfer = form.type.toLowerCase().startsWith('transfer');
          const tType = (t['Income/Expense'] || 'Expense').toLowerCase();
          if (isTargetXfer) return tType.startsWith('transfer');
          return tType === form.type.toLowerCase();
        });
        const sugs = matchedTxns.map(t => stripInstalmentSuffix(t.Note || '')).filter(n => {
          if (!n || seen.has(n.toLowerCase()) || !n.toLowerCase().includes(q)) return false;
          seen.add(n.toLowerCase());
          return true;
        }).slice(0, 15);
        setNoteSugs(sugs);
      }
    } else {
      setNoteSugs([]);
    }
  };

  const handleNoteKeyDown = (e, isInvestment = false) => {
    if (noteSugs.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedNoteIdx(prev => Math.min(prev + 1, noteSugs.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedNoteIdx(prev => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Enter') {
        if (selectedNoteIdx >= 0 && selectedNoteIdx < noteSugs.length) {
          e.preventDefault();
          const selected = noteSugs[selectedNoteIdx];
          const label = typeof selected === 'object' ? selected.note : selected;
          set('note', label);
          setNoteSugs([]);
          setSelectedNoteIdx(-1);
          setTimeout(() => descriptionRef.current?.focus(), 150);
          return;
        }
        e.preventDefault();
        setNoteSugs([]);
        setSelectedNoteIdx(-1);
        descriptionRef.current?.focus();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setNoteSugs([]);
        setSelectedNoteIdx(-1);
        return;
      }
    } else {
      if (e.key === 'Enter') {
        e.preventDefault();
        descriptionRef.current?.focus();
      }
    }
  };

  const isInvMode = Boolean(form.type === 'Investment' || form.type === 'BUY' || form.type === 'SELL');
  const canShowRecurring = !isInvMode && !isSplit && (!isEdit || !isInstalmentEdit);

  const currentTypes = TYPES;

  const validate = () => {
    const e = {};
    if (!form.date) e.date = 'Required';

    if (isInvMode && !isTransfer) {
      const invType = (form.investmentTransactionType || 'BUY').toUpperCase();
      if (!form.account) e.account = 'Select investment account';
      if (!form.securitySymbol && !form.note) e.securitySymbol = 'Enter security name or note';

      const q = parseFloat(form.quantity);
      const p = parseFloat(form.unitPrice);
      const v = parseFloat(form.tradeValue || form.amount);

      const hasQ = !isNaN(q) && q > 0;
      const hasP = !isNaN(p) && p > 0;
      const hasV = !isNaN(v) && v > 0;

      const suppliedCount = [hasQ, hasP, hasV].filter(Boolean).length;
      if (suppliedCount < 2) {
        e.tradeValue = 'Enter at least 2 of: Units, Price/NAV, Trade Value';
        if (!hasQ) e.quantity = 'Required (or enter Price + Trade Value)';
        if (!hasP) e.unitPrice = 'Required (or enter Units + Trade Value)';
      } else if (hasQ && hasP && hasV) {
        const expectedV = q * p;
        const diff = Math.abs(expectedV - v);
        const tolerance = Math.max(0.50, v * 0.01); // 50 paisa or 1% tolerance
        if (diff > tolerance) {
          e.tradeValue = `Trade Value (₹${v.toFixed(2)}) inconsistent with Units (${q}) × Price (₹${p}) = ₹${expectedV.toFixed(2)}`;
        }
      }

      if (invType === 'SELL') {
        if (fifoSellPreview && fifoSellPreview.error === 'INSUFFICIENT_HOLDINGS') {
          e.quantity = fifoSellPreview.message;
        }
        const effectiveCb = fifoSellPreview?.valid
          ? fifoSellPreview.allocatedCostBasis
          : parseFloat(form.costBasis);
        if (isNaN(effectiveCb) || effectiveCb < 0) {
          e.costBasis = 'FIFO cost basis unavailable for SELL transaction';
        }
      }
    } else if (isTransfer) {
      if (form.amount === '' || form.amount === undefined || isNaN(parseFloat(form.amount))) e.amount = 'Enter a valid amount';
      if (!form.fromAccount) e.fromAccount = 'Select from account';
      if (!form.toAccount) e.toAccount = 'Select to account';
    } else if (isSplit) {
      if (form.amount === '' || form.amount === undefined || isNaN(parseFloat(form.amount))) e.amount = 'Enter a valid amount';
      if (!form.account) e.account = 'Select account';
      if (form.amount && !isNaN(parseFloat(form.amount)) && Math.abs(splitRemaining) >= 0.01) {
        e.splits = `Allocated sum (₹${allocatedSplitSum}) must match entered total (₹${form.amount})`;
      }
      for (let i = 0; i < splits.length; i++) {
        if (!splits[i].category) e.splits = `Select category for split part ${i + 1}`;
        if (splits[i].amount === '' || isNaN(parseFloat(splits[i].amount))) e.splits = `Enter valid amount for split part ${i + 1}`;
        if (!splits[i].note || !splits[i].note.trim()) e.splits = `Enter note for split part ${i + 1}`;
      }
    } else {
      if (form.amount === '' || form.amount === undefined || isNaN(parseFloat(form.amount))) e.amount = 'Enter a valid amount';
      if (!form.account) e.account = 'Select account';
      if (!form.category) e.category = 'Select category';
    }

    if (recurringConfig?.type === 'instalment') {
      if (!form.note || !form.note.trim()) {
        e.note = 'Enter note for instalment description';
      }
    }
    setErrors(e); return Object.keys(e).length === 0;
  };

  const handleSave = async (shouldContinue = false) => {
    if (!validate() || saving) return;
    setSaving(true);
    try {
      const baseNote = form.note || '';
      const totalAmount = isSplit && allocatedSplitSum > 0 ? allocatedSplitSum : (parseFloat(form.amount) || 0);

      // Extract hashtags from Note & Description and combine with manual tags
      const noteAndDesc = isSplit
        ? splits.map(s => `${s.note || ''} ${s.description || ''}`).join(' ')
        : `${baseNote} ${form.description || ''}`;
      const extractedHashtags = (noteAndDesc.match(/#[a-zA-Z0-9_\u0900-\u097F-]+/g) || []).filter(t => !isSystemTag(t)).map(t => t.toLowerCase());
      const manualTags = getUserFacingTags(form.tags || '');

      // Preserve any existing system tags if editing an existing record or passed via prefill
      const originalSystemTags = isEdit
        ? (editTransaction?.Tags || editTransaction?.tags || '')
            .split(/[,|\n]/)
            .map(t => t.trim())
            .filter(isSystemTag)
        : initialSystemTags;

      const combinedTags = Array.from(new Set([...originalSystemTags, ...manualTags, ...extractedHashtags])).join(', ');

      // Derive sanitized dependent field values based on current active transaction type & parent accounts
      const mainAcctName = isTransfer ? (form.fromAccount || '') : (form.account || form.investmentAccount || '');
      const mainAcctObj = (accounts || []).find(a => (a.name || '').toLowerCase() === mainAcctName.toLowerCase()) || { name: mainAcctName, subAccounts: [] };
      const validMainSubs = getSortedSubs(mainAcctObj);
      const cleanSubAccount = validMainSubs.includes(isTransfer ? form.fromSubAccount : form.subAccount) ? (isTransfer ? form.fromSubAccount : form.subAccount) : '';

      const toAcctName = isTransfer ? (form.toAccount || '') : '';
      const toAcctObj = (accounts || []).find(a => (a.name || '').toLowerCase() === toAcctName.toLowerCase()) || { name: toAcctName, subAccounts: [] };
      const validToSubs = getSortedSubs(toAcctObj);
      const cleanToSubAccount = (isTransfer && validToSubs.includes(form.toSubAccount)) ? form.toSubAccount : '';

      const catName = isTransfer ? '' : (form.category || '');
      const validCatSubs = (categories?.[catName]?.subcategories || []).filter(s => s && s !== 'Default');
      const cleanSubcategory = (!isTransfer && !isInvMode && validCatSubs.includes(form.subcategory)) ? form.subcategory : 'Default';

      if (isSplit && !isTransfer) {
        if (!isEdit) {
          const splitGroupId = 'split-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
          for (const s of splits) {
            const splitAmt = parseFloat(s.amount) || 0;
            await addTransaction({
              Date: inputToStorage(form.date),
              Time: form.time || '',
              Account: form.account,
              Category: s.category,
              Subcategory: s.subcategory || 'Default',
              Note: s.note.trim(),
              Description: (s.description !== undefined ? s.description : form.description) || '',
              INR: splitAmt,
              Amount: String(splitAmt),
              Currency: 'INR',
              'Income/Expense': form.type,
              Tags: combinedTags,
              split_group_id: splitGroupId,
              SubAccount: cleanSubAccount,
            });
          }
          onClose();
          return;
        } else {
          // Editing existing split group or converting existing transaction to split
          const splitGroupId = editTransaction.split_group_id || ('split-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
          const existingIds = new Set(splitGroupTransactions.map(t => String(t._id || t.id)));
          const keptIds = new Set();

          for (let i = 0; i < splits.length; i++) {
            const s = splits[i];
            const splitAmt = parseFloat(s.amount) || 0;
            const txnData = {
              Date: inputToStorage(form.date),
              Time: form.time || '',
              Account: form.account,
              Category: s.category,
              Subcategory: s.subcategory || 'Default',
              Note: s.note.trim(),
              Description: (s.description !== undefined ? s.description : form.description) || '',
              INR: splitAmt,
              Amount: String(splitAmt),
              Currency: 'INR',
              'Income/Expense': form.type,
              Tags: combinedTags,
              split_group_id: splitGroupId,
              SubAccount: cleanSubAccount,
            };

            const existingTxnId = s.transactionId || (i === 0 && !isSplitEdit ? (editTransaction._id || editTransaction.id) : null);
            if (existingTxnId && existingIds.has(String(existingTxnId))) {
              keptIds.add(String(existingTxnId));
              await updateTransaction(existingTxnId, txnData);
            } else {
              await addTransaction(txnData);
            }
          }

          // Delete any existing split group transactions that were removed by the user
          for (const oldTxn of splitGroupTransactions) {
            const oldId = String(oldTxn._id || oldTxn.id);
            if (!keptIds.has(oldId)) {
              await deleteTransaction(oldId);
            }
          }

          onClose();
          return;
        }
      }

      if (recurringConfig) {
        const isoDate = form.date;
        const txnDate = inputToStorage(form.date);

        if (recurringConfig.type === 'instalment') {
          const rule = {
            rule_type: 'instalment', status: 'completed',
            txn_type: form.type,
            account: isTransfer ? form.fromAccount : form.account,
            from_account: isTransfer ? form.fromAccount : '',
            to_account: isTransfer ? form.toAccount : '',
            category: isTransfer ? 'Transfer' : form.category,
            subcategory: cleanSubcategory,
            base_note: baseNote, description: form.description || '',
            currency: 'INR', total_amount: totalAmount,
            total_days: recurringConfig.totalDays,
            start_date: isoDate,
            schedule_mode: recurringConfig.scheduleMode,
          };
          const schedule = buildInstalmentSchedule(rule);
          rule.total_parts = schedule.length;
          rule.completed_parts = schedule.length;
          rule.next_date = '';
          rule.end_date = schedule[schedule.length - 1]?.date || '';
          rule.amount_per_part = schedule[0]?.amount || 0;

          if (isEdit && editTransaction) {
            // Atomically convert original transaction to installment series and retire obsolete rule
            const [iy0, im0, id0] = schedule[0].date.split('-');
            const firstTxnDate = `${id0}/${im0}/${iy0}`;
            const firstPartData = {
              Date: firstTxnDate,
              Time: form.time || editTransaction?.time || '00:00',
              Account: isTransfer ? form.fromAccount : form.account,
              FromAccount: isTransfer ? form.fromAccount : '',
              ToAccount: isTransfer ? form.toAccount : '',
              Category: isTransfer ? 'Transfer' : form.category,
              Subcategory: cleanSubcategory,
              Note: buildInstalmentNote(baseNote, schedule[0].part, schedule[0].total),
              Description: form.description || '',
              INR: schedule[0].amount,
              Amount: String(schedule[0].amount),
              Currency: 'INR',
              'Income/Expense': form.type,
              Tags: combinedTags,
              receipt_image: form.receipt_image !== undefined ? form.receipt_image : (editTransaction?.receipt_image || ''),
              warranty_expiry: form.warranty_expiry !== undefined ? form.warranty_expiry : (editTransaction?.warranty_expiry || ''),
              serial_no: form.serial_no !== undefined ? form.serial_no : (editTransaction?.serial_no || ''),
              _id: editTransaction._id,
              SubAccount: cleanSubAccount,
              FromSubAccount: isTransfer ? cleanSubAccount : '',
              ToSubAccount: isTransfer ? cleanToSubAccount : '',
            };

            await convertTransactionToInstalment({
              transactionId: editTransaction._id,
              updatedTransactionData: firstPartData,
              instalmentRule: rule,
              schedule,
              oldRuleIdToRetire: (editTransaction?.recurring_rule_id && editTransaction.recurring_rule_id !== rule.id)
                ? editTransaction.recurring_rule_id
                : null
            });
            if (load) await load();
          } else {
            // New transaction: create rule and all parts
            const saved = await createRecurringRule(rule);
            for (const inst of schedule) {
              const [iy, im, id2] = inst.date.split('-');
              const instTxnDate = `${id2}/${im}/${iy}`;
              await addTransaction({
                Date: instTxnDate, Time: form.time || '00:00',
                Account: isTransfer ? form.fromAccount : form.account,
                FromAccount: isTransfer ? form.fromAccount : '',
                ToAccount: isTransfer ? form.toAccount : '',
                Category: isTransfer ? 'Transfer' : form.category,
                Subcategory: cleanSubcategory,
                Note: buildInstalmentNote(baseNote, inst.part, inst.total),
                Description: form.description || '',
                INR: inst.amount, Amount: String(inst.amount),
                Currency: 'INR', 'Income/Expense': form.type,
                recurring_rule_id: saved.id,
                Tags: combinedTags,
                SubAccount: cleanSubAccount,
                FromSubAccount: isTransfer ? cleanSubAccount : '',
                ToSubAccount: isTransfer ? cleanToSubAccount : '',
              });
            }
          }
        } else if (recurringConfig.type === 'repeat') {
          const nextDate = computeNextRepeatDate(isoDate, recurringConfig.frequency, recurringConfig.scheduleMode);
          const rule = {
            rule_type: 'repeat', status: 'active',
            txn_type: form.type,
            account: isTransfer ? form.fromAccount : form.account,
            from_account: isTransfer ? form.fromAccount : '',
            to_account: isTransfer ? form.toAccount : '',
            category: isTransfer ? 'Transfer' : form.category,
            subcategory: cleanSubcategory,
            base_note: baseNote, description: form.description || '',
            currency: 'INR', amount_per_part: totalAmount,
            start_date: isoDate,
            next_date: nextDate,
            schedule_mode: recurringConfig.scheduleMode,
            frequency: recurringConfig.frequency,
            completed_parts: 1,
          };
          const saved = await createRecurringRule(rule);
          const repeatData = {
            Date: txnDate, Time: form.time || '',
            Account: isTransfer ? form.fromAccount : form.account,
            FromAccount: isTransfer ? form.fromAccount : '',
            ToAccount: isTransfer ? form.toAccount : '',
            Category: isTransfer ? 'Transfer' : form.category,
            Subcategory: cleanSubcategory,
            Note: baseNote, Description: form.description || '',
            INR: totalAmount, Amount: form.amount,
            Currency: 'INR', 'Income/Expense': form.type,
            recurring_rule_id: saved.id,
            Tags: combinedTags,
            receipt_image: form.receipt_image !== undefined ? form.receipt_image : (editTransaction?.receipt_image || ''),
            warranty_expiry: form.warranty_expiry !== undefined ? form.warranty_expiry : (editTransaction?.warranty_expiry || ''),
            serial_no: form.serial_no !== undefined ? form.serial_no : (editTransaction?.serial_no || ''),
            SubAccount: cleanSubAccount,
            FromSubAccount: isTransfer ? cleanSubAccount : '',
            ToSubAccount: isTransfer ? cleanToSubAccount : '',
          };
          if (isEdit && editTransaction) {
            // Retire previous recurring rule if converting from an existing rule
            if (editTransaction.recurring_rule_id && editTransaction.recurring_rule_id !== saved.id) {
              try {
                if (modifyRecurringRule) {
                  await modifyRecurringRule(editTransaction.recurring_rule_id, { status: 'cancelled' });
                } else {
                  await updateRecurringRule(editTransaction.recurring_rule_id, { status: 'cancelled' });
                }
              } catch (e) {
                console.warn('Failed to retire obsolete recurring rule on repeat conversion:', e);
              }
            }
            await updateTransaction(editTransaction._id, {
              ...repeatData,
              _id: editTransaction._id
            });
          } else {
            await addTransaction(repeatData);
          }
        }
      } else {
        // Check if saving an investment transaction
        const isInvSave = Boolean(form.type === 'Investment' || form.type === 'BUY' || form.type === 'SELL');

        if (isInvSave && !isTransfer) {
          const invType = form.type === 'BUY' || form.type === 'SELL' ? form.type : (form.investmentTransactionType || 'BUY');
          let qty = parseFloat(form.quantity) || 0;
          let price = parseFloat(form.unitPrice) || 0;
          let tradeVal = parseFloat(form.tradeValue) || (qty * price) || parseFloat(form.amount) || 0;

          if (tradeVal > 0 && qty > 0 && (!price || price <= 0)) {
            price = parseFloat(roundNum(tradeVal / qty, 4));
          } else if (tradeVal > 0 && price > 0 && (!qty || qty <= 0)) {
            qty = parseFloat(roundNum(tradeVal / price, 3));
          } else if (qty > 0 && price > 0 && (!tradeVal || tradeVal <= 0)) {
            tradeVal = parseFloat(roundNum(qty * price, 2));
          }

          const mode = (form.settlementMode || 'ACTUAL').toUpperCase();
          const hasActual = form.actualAmount !== undefined && form.actualAmount !== null && form.actualAmount !== '' && !isNaN(parseFloat(form.actualAmount));
          const actualAmt = hasActual ? parseFloat(form.actualAmount) : 0;

          let totCharges = totalCharges;
          let costBasis = parseFloat(form.costBasis) || 0;
          let realizedPnl = parseFloat(form.realizedPnl) || 0;
          let effectiveCashVal = tradeVal;

          if (mode === 'ACTUAL') {
            if (invType === 'BUY') {
              totCharges = hasActual ? Math.max(0, Math.round((actualAmt - tradeVal) * 100) / 100) : 0;
              costBasis = hasActual ? actualAmt : tradeVal;
              effectiveCashVal = costBasis;
            } else if (invType === 'SELL') {
              totCharges = hasActual ? Math.max(0, Math.round((tradeVal - actualAmt) * 100) / 100) : 0;
              const netProc = hasActual ? actualAmt : tradeVal;
              effectiveCashVal = netProc;
              const cb = fifoSellPreview?.valid
                ? fifoSellPreview.allocatedCostBasis
                : (parseFloat(form.costBasis) || 0);
              costBasis = cb;
              realizedPnl = Math.round((netProc - cb) * 100) / 100;
            }
          } else {
            // BREAKDOWN
            totCharges = totalCharges;
            if (invType === 'BUY') {
              costBasis = Math.round((tradeVal + totCharges) * 100) / 100;
              effectiveCashVal = costBasis;
            } else if (invType === 'SELL') {
              const netProc = Math.round((tradeVal - totCharges) * 100) / 100;
              effectiveCashVal = netProc;
              const cb = fifoSellPreview?.valid
                ? fifoSellPreview.allocatedCostBasis
                : (parseFloat(form.costBasis) || 0);
              costBasis = cb;
              realizedPnl = Math.round((netProc - cb) * 100) / 100;
            }
          }

          const ownerTag = (form.owner === 'External' || form.owner === 'EXTERNAL')
            ? 'EXTERNAL'
            : 'PERSONAL';

          const invTagTokens = [`Ownership:${ownerTag}`];
          if (form.folio && form.folio.trim()) {
            invTagTokens.push(`Folio:${form.folio.trim()}`);
          }
          if (form.holdingMode && form.holdingMode.trim()) {
            invTagTokens.push(`Mode:${form.holdingMode.trim().toUpperCase()}`);
          }
          const structuredInvTag = invTagTokens.join('|');

          // Filter out previous structured tokens from manual tags
          const cleanManualTags = getUserFacingTags(form.tags || '');
          const extractedInvHashtags = (noteAndDesc.match(/#[a-zA-Z0-9_\u0900-\u097F-]+/g) || []).filter(t => !isSystemTag(t)).map(t => t.toLowerCase());

          const finalInvTags = Array.from(new Set([
            structuredInvTag,
            ...cleanManualTags,
            ...extractedInvHashtags
          ])).join(', ');

          const isExternal = ownerTag === 'EXTERNAL';
          const currentInvAcct = form.investmentAccount || form.account || '';
          const currentSubAcct = cleanSubAccount;
          const fundingBankAcct = isExternal ? '' : ((invType === 'BUY' ? form.fundingAccount : (form.settlementAccount || form.fundingAccount)) || '');
          const isFundedFromBank = Boolean(!isExternal && fundingBankAcct && fundingBankAcct.toLowerCase() !== currentInvAcct.toLowerCase());

          // For BUY: money leaves fundingBankAcct (FromAccount) and enters currentInvAcct (ToAccount)
          // For SELL: money leaves currentInvAcct (FromAccount) and enters fundingBankAcct (ToAccount)
          // For External: zero personal cash impact
          const fromAcct = isExternal
            ? currentInvAcct
            : (invType === 'BUY' ? (isFundedFromBank ? fundingBankAcct : currentInvAcct) : currentInvAcct);

          const toAcct = isExternal
            ? currentInvAcct
            : (invType === 'BUY' ? currentInvAcct : (isFundedFromBank ? fundingBankAcct : currentInvAcct));

          // In double-entry, Account represents the primary source / outflow account:
          const primaryAcct = isExternal
            ? currentInvAcct
            : (isFundedFromBank && invType === 'BUY' ? fundingBankAcct : currentInvAcct);

          // Preserve exact Amount & INR semantics for historical CAS vs other investment records:
          // Investment transaction amount is ALWAYS gross Trade Value for Personal, 0 for External
          const isCasSell = isEdit && invType === 'SELL' && (parseFloat(editTransaction?.INR || 0) === 0 || String(editTransaction?.Amount || '') === '0.0') && !isFundedFromBank;
          const savedInr = isExternal ? 0 : (isCasSell ? 0 : tradeVal);
          const savedAmount = isExternal ? '0' : (isCasSell ? (editTransaction?.Amount || '0.0') : String(tradeVal));
          const cashImpact = isExternal ? 0 : (isCasSell ? 0 : (invType === 'BUY' ? -tradeVal : tradeVal));

          const fromSub = isExternal
            ? currentSubAcct
            : (invType === 'BUY' ? (isFundedFromBank ? '' : currentSubAcct) : currentSubAcct);

          const toSub = isExternal
            ? currentSubAcct
            : (invType === 'BUY' ? currentSubAcct : (isFundedFromBank ? '' : currentSubAcct));

          const invTxnId = isEdit ? (editTransaction._id || editTransaction.id || editTransaction.ID) : uuid();

          const invData = {
            Date: inputToStorage(form.date),
            Time: form.time || '',
            Account: primaryAcct,
            FromAccount: fromAcct,
            ToAccount: toAcct,
            Category: currentInvAcct,
            Subcategory: cleanSubcategory,
            Note: baseNote || form.securitySymbol || '',
            Description: form.description || (isEdit ? (editTransaction?.Description || '') : ''),
            INR: savedInr,
            Amount: savedAmount,
            Currency: 'INR',
            'Income/Expense': isEdit ? (editTransaction?.['Income/Expense'] || 'Transfer-Out') : 'Transfer-Out',
            recurring_rule_id: editTransaction?.recurring_rule_id || '',
            Tags: finalInvTags,
            receipt_image: form.receipt_image || '',
            warranty_expiry: form.warranty_expiry || '',
            serial_no: form.serial_no || '',
            _id: invTxnId,
            ID: invTxnId,
            InvestmentAccount: currentInvAcct,
            investment_account: currentInvAcct,
            SubAccount: currentSubAcct,
            FromSubAccount: fromSub,
            ToSubAccount: toSub,
            InvestmentTransactionType: invType,
            Brokerage: currentSubAcct,
            SecuritySymbol: form.securitySymbol || baseNote || '',
            SecurityDisplayName: (() => {
              if (form.securityDisplayName) return form.securityDisplayName;
              const res = resolveSecurity(form.securitySymbol || baseNote);
              return (res && res.isResolved && res.displayName) ? res.displayName : (baseNote || form.securitySymbol || '');
            })(),
            SecurityISIN: (() => {
              if (form.securityISIN) return form.securityISIN;
              const res = resolveSecurity(form.securitySymbol || baseNote);
              return (res && res.isResolved && res.isin) ? res.isin : (isEdit ? (editTransaction?.SecurityISIN || '') : '');
            })(),
            HoldingMode: form.holdingMode || (currentSubAcct.toLowerCase().includes('groww') ? 'DEMAT' : 'NON_DEMAT'),
            holding_mode: form.holdingMode || (currentSubAcct.toLowerCase().includes('groww') ? 'DEMAT' : 'NON_DEMAT'),
            FolioNumber: form.folio || '',
            folio_number: form.folio || '',
            OwnershipTag: ownerTag,
            ownership_tag: ownerTag,
            Quantity: qty,
            UnitPrice: price,
            TradeValue: tradeVal,
            SettlementMode: mode,
            settlement_mode: mode,
            ActualAmount: hasActual ? actualAmt : '',
            actual_amount: hasActual ? actualAmt : 0,
            CostBasis: costBasis,
            RealizedPnl: realizedPnl,
            BrokerageCharges: parseFloat(form.brokerageCharges) || 0,
            brokerage_charges: parseFloat(form.brokerageCharges) || 0,
            ExchangeCharges: parseFloat(form.exchangeCharges) || 0,
            exchange_charges: parseFloat(form.exchangeCharges) || 0,
            STTCharges: parseFloat(form.sttCharges) || 0,
            stt_charges: parseFloat(form.sttCharges) || 0,
            SEBICharges: parseFloat(form.sebiCharges) || 0,
            sebi_charges: parseFloat(form.sebiCharges) || 0,
            StampDutyCharges: parseFloat(form.stampDutyCharges) || 0,
            stamp_duty_charges: parseFloat(form.stampDutyCharges) || 0,
            GSTCharges: parseFloat(form.gstCharges) || 0,
            gst_charges: parseFloat(form.gstCharges) || 0,
            DPCharges: parseFloat(form.dpCharges) || 0,
            dp_charges: parseFloat(form.dpCharges) || 0,
            CDSLCharges: parseFloat(form.cdslCharges) || 0,
            cdsl_charges: parseFloat(form.cdslCharges) || 0,
            OtherCharges: parseFloat(form.otherCharges) || 0,
            other_charges: parseFloat(form.otherCharges) || 0,
            TotalCharges: totCharges,
            total_charges: totCharges,
            CashImpact: cashImpact,
            PositionQuantityChange: invType === 'SELL' ? -Math.abs(qty) : Math.abs(qty),
            Source: isEdit ? (editTransaction?.Source || 'Manual') : 'Manual',
            AccountingClassification: isEdit ? (editTransaction?.AccountingClassification || 'REAL_INVESTMENT_TRANSACTION') : 'REAL_INVESTMENT_TRANSACTION'
          };

          if (isEdit) {
            await updateTransaction(invTxnId, invData);
          } else {
            await addTransaction(invData);
            if (bookmarkTransaction?.id && recordBookmarkUsage) {
              try {
                await recordBookmarkUsage(bookmarkTransaction.id);
              } catch (err) {
                console.warn('Failed to record bookmark usage:', err);
              }
            }
            if (form.planId && advancePlanDueDate) {
              try {
                await advancePlanDueDate(form.planId, form.date);
              } catch (err) {
                console.warn('Failed to advance plan due date:', err);
              }
            }
          }

          // ── Linked Brokerage Charge Transaction (Zerodha Charge Pattern) ──────────
          // When totCharges > 0 and transaction is personal, create/update a separate charge transaction.
          const existingCharge = transactions.find(t =>
            t.split_group_id === `inv_charge_${invTxnId}` ||
            (t.tags || t.Tags || '').includes(`#inv_charge:${invTxnId}`)
          );

          if (totCharges > 0 && !isExternal) {
            const chargeTxnId = existingCharge ? (existingCharge._id || existingCharge.id || existingCharge.ID) : uuid();
            const chargeSourceAcct = isFundedFromBank ? fundingBankAcct : (currentInvAcct || 'Share Market');
            const chargeFromSub = isFundedFromBank ? '' : currentSubAcct;

            const chargeData = {
              _id: chargeTxnId,
              ID: chargeTxnId,
              Date: inputToStorage(form.date),
              Time: form.time || '',
              Account: chargeSourceAcct,
              FromAccount: chargeSourceAcct,
              ToAccount: '',
              Category: 'Investment Charges',
              Subcategory: currentSubAcct || 'Default',
              Note: `${baseNote || form.securityDisplayName || form.securitySymbol || 'Investment'} Brokerage Charges`,
              Description: `Brokerage & statutory charges for ${baseNote || form.securityDisplayName || form.securitySymbol || 'Investment'}`,
              INR: totCharges,
              Amount: String(totCharges),
              Currency: 'INR',
              'Income/Expense': 'Expense',
              recurring_rule_id: '',
              Tags: `${currentSubAcct || 'Brokerage'}|Ledger|CHARGE #inv_charge:${invTxnId}`,
              split_group_id: `inv_charge_${invTxnId}`,
              SubAccount: currentSubAcct,
              FromSubAccount: chargeFromSub,
              ToSubAccount: '',
              InvestmentTransactionType: 'CHARGE',
              Brokerage: currentSubAcct,
              SecuritySymbol: form.securitySymbol || '',
              SecurityDisplayName: form.securityDisplayName || '',
              TradeValue: totCharges,
              CashImpact: -totCharges
            };

            if (existingCharge) {
              await updateTransaction(chargeTxnId, chargeData);
            } else {
              await addTransaction(chargeData);
            }
          } else if (existingCharge) {
            // Charges became 0 -> delete existing linked charge
            await deleteTransaction(existingCharge._id || existingCharge.id || existingCharge.ID);
          }
        } else {
          // Normal single transaction or instalment edit
          const isInstalmentEdit = isEdit && (Boolean(instInfo) || linkedRule?.rule_type === 'instalment');
          const thisNote = isInstalmentEdit && instInfo
            ? `${baseNote} (${instInfo.part}/${instInfo.total})`.trim()
            : baseNote;
          const isChargeEdit = isEdit && editTransaction?.InvestmentTransactionType === 'CHARGE' && form.type === 'Expense';
          const data = {
            Date: inputToStorage(form.date), Time: form.time || '',
            Account: isTransfer ? form.fromAccount : form.account,
            FromAccount: isTransfer ? form.fromAccount : (isChargeEdit ? (editTransaction?.FromAccount || form.account) : ''),
            ToAccount: isTransfer ? form.toAccount : '',
            Category: isTransfer ? 'Transfer' : form.category,
            Subcategory: form.subcategory || 'Default',
            Note: thisNote, Description: form.description || '',
            INR: totalAmount, Amount: form.amount,
            Currency: 'INR', 'Income/Expense': form.type,
            recurring_rule_id: editTransaction?.recurring_rule_id || '',
            Tags: combinedTags,
            receipt_image: form.receipt_image || '',
            warranty_expiry: form.warranty_expiry || '',
            serial_no: form.serial_no || '',
            _id: editTransaction?._id,
            SubAccount: isTransfer ? form.fromSubAccount : form.subAccount,
            FromSubAccount: isTransfer ? form.fromSubAccount : (isChargeEdit ? (form.subAccount || editTransaction?.FromSubAccount || '') : ''),
            ToSubAccount: isTransfer ? form.toSubAccount : '',
            ...(isChargeEdit ? {
              InvestmentTransactionType: 'CHARGE',
              Brokerage: editTransaction?.Brokerage || (isTransfer ? form.fromSubAccount : form.subAccount) || '',
              SecuritySymbol: editTransaction?.SecuritySymbol || '',
              SecurityDisplayName: editTransaction?.SecurityDisplayName || '',
              SecurityISIN: editTransaction?.SecurityISIN || '',
              TradeValue: totalAmount,
              CashImpact: -totalAmount,
              split_group_id: editTransaction?.split_group_id || '',
              AccountingClassification: editTransaction?.AccountingClassification || 'REAL_INVESTMENT_TRANSACTION',
              Source: editTransaction?.Source || 'Manual',
            } : {})
          };
          if (isInstalmentEdit) {
            await updateInstalmentSiblings(editTransaction.recurring_rule_id, data, editTransaction);
          } else if (isEdit) {
            await updateTransaction(editTransaction._id, data);
          } else {
            await addTransaction(data);
            if (form.planId && advancePlanDueDate) {
              try {
                await advancePlanDueDate(form.planId, form.date);
              } catch (err) {
                console.warn('Failed to advance plan due date:', err);
              }
            }
          }
        }
      }
      if (shouldContinue) {
        setForm(p => ({
          ...p,
          amount: '',
          note: '',
          description: '',
          tags: '',
        }));
        setRecurringConfig(null);
        setShowRecurring(false);
        setErrors({});
        setSaving(false);
        setTimeout(() => {
          amountRef.current?.focus();
        }, 100);
        if (onSaveAndContinue) onSaveAndContinue();
      } else {
        onClose();
      }
    } finally { setSaving(false); }
  };

  // Escape key listener to close modal
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  return (
    <>
      <div
        className="overlay"
        onClick={onClose}
        onMouseDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
      />
      <div
        className="fullscreen-modal"
        data-type={form.type}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="add-hdr">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="add-title">{form.type === 'Transfer-Out' ? 'Transfer' : form.type || (isEdit ? 'Edit' : 'Add')}</div>
            {!isEdit && (
              <button
                type="button"
                onClick={() => handlePasteAndParseSMS()}
                style={{
                  background: 'rgba(0, 229, 160, 0.15)',
                  border: '1px solid var(--accent)',
                  color: 'var(--accent)',
                  borderRadius: 12,
                  padding: '3px 8px',
                  fontSize: '0.68rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 3
                }}
              >
                ⚡ Paste SMS / UPI
              </button>
            )}
          </div>
          <button className="add-close" onClick={onClose}>✕</button>
        </div>
        {smsFeedback && (
          <div style={{
            background: smsFeedback.includes('Pre-filled') ? 'rgba(0,229,160,0.15)' : 'rgba(255,77,106,0.15)',
            color: smsFeedback.includes('Pre-filled') ? 'var(--income)' : 'var(--expense)',
            fontSize: '0.72rem', fontWeight: 700, padding: '4px 14px', textAlign: 'center'
          }}>
            {smsFeedback}
          </div>
        )}
        <div className="type-tabs">
          {currentTypes.map(tp => (
            <button key={tp.id} className={`type-tab ${tp.cls} ${form.type === tp.id ? 'active' : ''}`} onClick={() => {
              set('type', tp.id);
              if (noteFocused) {
                const norm = normalizeSuggestionQuery(form.note);
                if (!norm) {
                  setNoteSugs(getRecentAndMostUsedNotes(tp.id));
                } else {
                  const q = norm.toLowerCase(), seen = new Set();
                  const matched = transactions
                    .filter(t => (t['Income/Expense'] || 'Expense').toLowerCase() === tp.id.toLowerCase())
                    .map(t => stripInstalmentSuffix(t.Note || ''))
                    .filter(n => {
                      if (!n || seen.has(n) || !n.toLowerCase().includes(q)) return false;
                      seen.add(n);
                      return true;
                    }).slice(0, 6);
                  setNoteSugs(matched);
                }
              }
            }}>
              {tp.label}
            </button>
          ))}
        </div>

        <div className="add-form">
          {isInvMode ? (
            <>
              {/* Investment Mode Toggle Pills */}
              <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                <button
                  type="button"
                  style={{
                    flex: 1, padding: '8px 12px', borderRadius: 'var(--r-md)', fontWeight: 800, fontSize: '0.82rem',
                    background: (form.investmentTransactionType || 'BUY') === 'BUY' ? 'rgba(0,229,160,0.2)' : 'var(--bg-input)',
                    color: (form.investmentTransactionType || 'BUY') === 'BUY' ? 'var(--income)' : 'var(--text-muted)',
                    border: `1.5px solid ${(form.investmentTransactionType || 'BUY') === 'BUY' ? 'var(--income)' : 'var(--border)'}`,
                    cursor: 'pointer', transition: 'var(--transition)'
                  }}
                  onClick={() => {
                    setForm(prev => {
                      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();
                      const tradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
                      if (mode === 'BREAKDOWN') {
                        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
                          (parseFloat(prev.exchangeCharges) || 0) +
                          (parseFloat(prev.sttCharges) || 0) +
                          (parseFloat(prev.sebiCharges) || 0) +
                          (parseFloat(prev.stampDutyCharges) || 0) +
                          (parseFloat(prev.gstCharges) || 0) +
                          (parseFloat(prev.dpCharges) || 0) +
                          (parseFloat(prev.otherCharges) || 0);
                        return {
                          ...prev,
                          investmentTransactionType: 'BUY',
                          costBasis: roundNum(tradeVal + sumExistingCharges, 2)
                        };
                      } else {
                        const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
                        return {
                          ...prev,
                          investmentTransactionType: 'BUY',
                          costBasis: roundNum(hasActual ? parseFloat(prev.actualAmount) : tradeVal, 2)
                        };
                      }
                    });
                  }}
                >
                  🟢 BUY
                </button>
                <button
                  type="button"
                  style={{
                    flex: 1, padding: '8px 12px', borderRadius: 'var(--r-md)', fontWeight: 800, fontSize: '0.82rem',
                    background: form.investmentTransactionType === 'SELL' ? 'rgba(255,77,106,0.2)' : 'var(--bg-input)',
                    color: form.investmentTransactionType === 'SELL' ? 'var(--expense)' : 'var(--text-muted)',
                    border: `1.5px solid ${form.investmentTransactionType === 'SELL' ? 'var(--expense)' : 'var(--border)'}`,
                    cursor: 'pointer', transition: 'var(--transition)'
                  }}
                  onClick={() => {
                    setForm(prev => {
                      const mode = (prev.settlementMode || 'ACTUAL').toUpperCase();
                      const tradeVal = parseFloat(prev.tradeValue || prev.amount) || 0;
                      if (mode === 'BREAKDOWN') {
                        const sumExistingCharges = (parseFloat(prev.brokerageCharges) || 0) +
                          (parseFloat(prev.exchangeCharges) || 0) +
                          (parseFloat(prev.sttCharges) || 0) +
                          (parseFloat(prev.sebiCharges) || 0) +
                          (parseFloat(prev.stampDutyCharges) || 0) +
                          (parseFloat(prev.gstCharges) || 0) +
                          (parseFloat(prev.dpCharges) || 0) +
                          (parseFloat(prev.otherCharges) || 0);
                        const netProc = tradeVal - sumExistingCharges;
                        const cb = parseFloat(prev.costBasis);
                        const nextPnl = !isNaN(cb) ? roundNum(netProc - cb, 2) : prev.realizedPnl;
                        return {
                          ...prev,
                          investmentTransactionType: 'SELL',
                          realizedPnl: nextPnl
                        };
                      } else {
                        const hasActual = prev.actualAmount !== undefined && prev.actualAmount !== null && prev.actualAmount !== '' && !isNaN(parseFloat(prev.actualAmount));
                        const netProc = hasActual ? parseFloat(prev.actualAmount) : tradeVal;
                        const cb = parseFloat(prev.costBasis);
                        const nextPnl = !isNaN(cb) ? roundNum(netProc - cb, 2) : prev.realizedPnl;
                        return {
                          ...prev,
                          investmentTransactionType: 'SELL',
                          realizedPnl: nextPnl
                        };
                      }
                    });
                  }}
                >
                  🔴 {isMutualFundSelected ? 'REDEEM' : 'SELL'}
                </button>
                {!isEdit && (investmentPlans || []).filter(p => p.active !== false).length > 0 && (
                  <button
                    type="button"
                    style={{
                      padding: '8px 12px', borderRadius: 'var(--r-md)', fontWeight: 700, fontSize: '0.78rem',
                      background: 'rgba(56, 189, 248, 0.12)', color: '#38bdf8', border: '1px solid rgba(56, 189, 248, 0.3)',
                      cursor: 'pointer', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 5
                    }}
                    onClick={() => setShowPlanPicker(true)}
                    title="Choose from recurring Investment Plans (SIP)"
                  >
                    <span>📊</span> Plan
                  </button>
                )}
              </div>

              {/* Owner Selector */}
              <div className="form-group">
                <label className="form-label">Owner</label>
                <div className="owner-selector">
                  {['Myself', 'External'].map(o => (
                    <button
                      key={o}
                      type="button"
                      className={`owner-btn ${o.toLowerCase()} ${(form.owner || 'Myself') === o ? 'active' : ''}`}
                      onClick={() => handleOwnerChange(o)}
                    >
                      {o === 'Myself' ? '👤 Myself' : '👥 External'}
                    </button>
                  ))}
                </div>
              </div>

              {form.owner === 'External' && (
                <div className="owner-info-pill">
                  <span>👥 <strong>External Holding</strong> · Excluded from personal net worth & cash balance · Full ₹{form.tradeValue || form.amount || '0'} economic cost basis recorded</span>
                </div>
              )}

              {/* 1. Date & Time */}
              <div className="form-group date-time-group">
                <label className="form-label">Date</label>
                <div className="date-time-row">
                  <div className="date-time-inputs">
                    <input className={`form-input ${errors.date ? 'err' : ''}`} type="date" value={form.date} onChange={e => set('date', e.target.value)} onFocus={() => setPickerState(null)} />
                    <input className="form-input" type="time" value={form.time} onChange={e => set('time', e.target.value)} onFocus={() => setPickerState(null)} />
                  </div>
                </div>
              </div>

              {/* 2. Investment Account */}
              <PickerFieldFR
                setPickerState={setPickerState}
                ref={accountRef}
                label="Investment Account"
                value={form.investmentAccount || form.account}
                placeholder="Select investment account"
                error={errors.account}
                items={accountList}
                recent={recentAccounts}
                onSelect={v => {
                  const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === v.toLowerCase()) || { name: v, subAccounts: [] };
                  const subs = getSortedSubs(matched);
                  const nextSub = subs.length > 0 ? (subs.includes(form.subAccount) ? form.subAccount : '') : '';
                  setForm(prev => ({
                    ...prev,
                    investmentAccount: v,
                    account: v,
                    subAccount: nextSub
                  }));
                  if (pickerState && (pickerState.type === 'platformsubaccount' || pickerState.type === 'subaccount') && nextSub === '') {
                    setPickerState(null);
                  }
                  goNextEmpty({ key: 'investmentAccount', val: v, subAccount: nextSub });
                }}
                onAfterSelect={() => setPickerState(null)}
                onReorder={() => setReorderScreen('accounts')}
                active={pickerState && pickerState.type === 'investmentaccount'}
              />

              {/* 3. Platform / Subaccount */}
              {selectedAcctObj && getSortedSubs(selectedAcctObj).length > 0 && (
                <PickerFieldFR
                  setPickerState={setPickerState}
                  ref={subAccountRef}
                  label="Platform / Subaccount"
                  value={form.subAccount}
                  placeholder="Select Platform / Subaccount"
                  items={getSortedSubs(selectedAcctObj)}
                  onSelect={v => {
                    set('subAccount', v);
                    const folioRes = resolveKnownFolioAndMode({
                      owner: form.owner || 'Myself',
                      platform: v,
                      isin: form.securityISIN,
                      security: form.securitySymbol,
                      transactions
                    });
                    if (folioRes.folio) {
                      setForm(p => ({
                        ...p,
                        subAccount: v,
                        folio: folioRes.folio,
                        holdingMode: folioRes.holdingMode || p.holdingMode
                      }));
                    }
                    goNextEmpty({ key: 'subAccount', val: v });
                  }}
                  onAfterSelect={() => setPickerState(null)}
                  active={pickerState && (pickerState.label === 'Platform / Subaccount' || pickerState.type === 'platformsubaccount')}
                />
              )}

              {/* 4. Funding Account (BUY) or Settlement Account (SELL) - Personal Only */}
              {(!form.owner || form.owner === 'Myself') && (
                <div className="form-group">
                  <label className="form-label">
                    {(form.investmentTransactionType || 'BUY') === 'BUY' ? 'Funding Account' : 'Settlement Account'}
                  </label>
                  <select
                    ref={fundingAccountRef}
                    className="form-input"
                    value={(form.investmentTransactionType || 'BUY') === 'BUY' ? form.fundingAccount : (form.settlementAccount || form.fundingAccount)}
                    onChange={e => {
                      const val = e.target.value;
                      setForm(p => ({ ...p, fundingAccount: val, settlementAccount: val }));
                      goNextEmpty({ key: 'fundingAccount', val });
                    }}
                  >
                    <option value="">(None / Direct Portfolio Cash)</option>
                    {accountList.filter(a => a.toLowerCase() !== (form.investmentAccount || form.account || '').toLowerCase()).map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </div>
              )}

              {/* 5. Security / Fund */}
              <div className="form-group" style={{ position: 'relative' }}>
                <label className="form-label">Security / Fund</label>
                <input
                  ref={secRef}
                  className={`form-input ${errors.securitySymbol ? 'err' : ''}`}
                  type="text"
                  value={form.securitySymbol}
                  onFocus={() => {
                    setPickerState(null);
                    setSecFocused(true);
                    setSelectedSecIdx(-1);
                    if (isInvestmentSell) {
                      const q = (form.securitySymbol || '').trim().toLowerCase();
                      setSecSugs(availableSellHoldings.filter(h =>
                        !q || h.symbol.toLowerCase().includes(q) || h.displayName.toLowerCase().includes(q)
                      ));
                    } else if (form.securitySymbol && form.securitySymbol.trim()) {
                      handleSecurityChange(form.securitySymbol);
                    } else {
                      setSecSugs(searchSecurities('', investmentSecurities));
                    }
                  }}
                  onChange={e => handleSecurityChange(e.target.value)}
                  onKeyDown={e => {
                    handleSuggestionKeyDown({
                      e,
                      suggestions: secSugs,
                      selectedIndex: selectedSecIdx,
                      setSelectedIndex: setSelectedSecIdx,
                      onSelect: (s) => {
                        handleSelectSecurity(s);
                        setSelectedSecIdx(-1);
                      },
                      onClose: () => {
                        setSecFocused(false);
                        setSelectedSecIdx(-1);
                      },
                    });
                  }}
                  onBlur={() => {
                    setTimeout(() => setSecFocused(false), 220);
                    if (form.securitySymbol && form.securitySymbol.trim()) {
                      const resolved = resolveSecurity(form.securitySymbol);
                      if (!noteUserEditedRef.current && (!form.note || !form.note.trim())) {
                        const cleanName = resolved.displayName || cleanSecurityToNote(form.securitySymbol) || form.securitySymbol.trim();
                        set('note', cleanName);
                      }
                      if (resolved.isResolved && resolved.isin && !form.securityISIN) {
                        set('securityISIN', resolved.isin);
                      }
                    }
                  }}
                />
                {errors.securitySymbol && <div className="field-error" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 3 }}>{errors.securitySymbol}</div>}
                {secFocused && secSugs.length > 0 && (
                  <div style={{
                    position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 100,
                    background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 10,
                    boxShadow: '0 8px 24px rgba(0,0,0,0.4)', maxHeight: 220, overflowY: 'auto', marginTop: 4
                  }}>
                    {secSugs.map((s, idx) => (
                      <div
                        key={idx}
                        ref={el => { if (idx === selectedSecIdx && el) el.scrollIntoView({ block: 'nearest' }); }}
                        style={{
                          padding: '8px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)',
                          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                          transition: 'background 0.1s',
                          background: idx === selectedSecIdx ? 'var(--bg-hover)' : 'transparent'
                        }}
                        onMouseDown={() => handleSelectSecurity(s)}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                            {s.displayName || s.symbol}
                          </span>
                          <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>
                            {[
                              s.exchange && s.symbol ? `${s.exchange}: ${s.symbol}` : (s.symbol || ''),
                              s.bseCode ? `BSE: ${s.bseCode}` : '',
                              s.schemeCode ? `Code: ${s.schemeCode}` : '',
                              s.isin ? `ISIN: ${s.isin}` : 'ISIN missing',
                              s.folio ? `Folio: ${s.folio}` : '',
                              s.availableQuantity !== undefined ? `Avail: ${s.availableQuantity} (Avg ₹${Number(s.averageAcquisitionCost || 0).toFixed(2)})` : ''
                            ].filter(Boolean).join(' • ')}
                          </span>
                          {s.isinConflict && (
                            <span style={{ fontSize: '0.64rem', color: '#ffb74d', fontWeight: 700 }}>
                              Review ISIN: conflicting or missing ISIN
                            </span>
                          )}
                        </div>
                        <span style={{
                          fontSize: '0.65rem', fontWeight: 700, padding: '2px 6px', borderRadius: 4,
                          background: s.assetType === 'ETF' ? 'rgba(255, 183, 77, 0.15)' : s.assetType === 'EQUITY' ? 'rgba(99, 179, 237, 0.15)' : 'rgba(0, 229, 160, 0.15)',
                          color: s.assetType === 'ETF' ? '#ffb74d' : s.assetType === 'EQUITY' ? '#63b3ed' : 'var(--income)'
                        }}>
                          {s.assetType || 'SECURITY'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 6. Note */}
              <div className="form-group">
                <label className="form-label">Note</label>
                <div style={{ position: 'relative', flex: 1 }}>
                  <input
                    ref={el => { textInputRef(el); noteRef.current = el; }}
                    className="form-input"
                    type="text"
                    value={form.note}
                    style={{ paddingRight: (form.note || noteFocused) ? '30px' : undefined }}
                    autoComplete="on" autoCorrect="on" spellCheck="true" autoCapitalize="sentences"
                    onChange={e => handleNoteChange(e.target.value)}
                    onFocus={handleNoteFocus}
                    onBlur={() => { setNoteFocused(false); setTimeout(() => setNoteSugs([]), 180); }}
                    onKeyDown={e => handleNoteKeyDown(e, true)}
                  />
                  {noteFocused && (
                    <button
                      type="button"
                      onMouseDown={e => { e.preventDefault(); set('note', ''); setNoteSugs([]); setSelectedNoteIdx(-1); setNoteFocused(false); }}
                      style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.8rem', lineHeight: 1, padding: '4px', borderRadius: '50%', zIndex: 1 }}
                    >
                      ✕
                    </button>
                  )}
                  {noteSugs.length > 0 && (
                    <div className="note-sug-list">
                      {noteSugs.map((s, idx) => {
                        const isObj = typeof s === 'object';
                        const label = isObj ? s.note : s;
                        return (
                          <div
                            key={label}
                            ref={el => { if (idx === selectedNoteIdx && el) el.scrollIntoView({ block: 'nearest' }); }}
                            className={`note-sug-item ${idx === selectedNoteIdx ? 'selected' : ''}`}
                            onMouseDown={() => { set('note', label); setNoteSugs([]); setSelectedNoteIdx(-1); }}
                            style={{ display: 'flex', alignItems: 'center' }}
                          >
                            <span className="note-sug-text">{label}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* 7. Controlled 2-of-3 inputs: Units, NAV/Price, Trade Value */}
              <div className="inv-qty-price-row" style={{ display: 'flex', gap: 8 }}>
                <div className="form-group" style={{ flex: 1, margin: 0, minWidth: 0 }}>
                  <label className="form-label inv-qty-label">Units / Quantity</label>
                  <div className={`inv-qty-input-wrap ${errors.quantity ? 'err' : ''}`}>
                    <input
                      ref={quantityRef}
                      className={`form-input inv-qty-input ${isInvestmentSell && fifoSellPreview?.availableQuantityBeforeSale > 0 ? 'has-all-chip' : ''} ${errors.quantity ? 'err' : ''}`}
                      data-testid="inv-quantity-input"
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck="false"
                      placeholder="0.000"
                      value={form.quantity}
                      onFocus={handleNumberFocus}
                      onClick={handleNumberFocus}
                      onContextMenu={handleNumberContextMenu}
                      onChange={e => handleUnitsChange(e.target.value, false)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); unitPriceRef.current?.focus(); } }}
                    />
                    {isInvestmentSell && fifoSellPreview && fifoSellPreview.availableQuantityBeforeSale > 0 && (
                      <button
                        type="button"
                        className={`inv-all-chip ${isAllQuantitySelected ? 'active' : ''}`}
                        data-testid="sell-all-chip"
                        aria-pressed={isAllQuantitySelected}
                        title={`Populate full available quantity (${fifoSellPreview.availableQuantityBeforeSale})`}
                        onClick={() => {
                          const fullQty = fifoSellPreview.availableQuantityBeforeSale;
                          if (fullQty > 0) {
                            handleUnitsChange(String(fullQty), true);
                          }
                        }}
                      >
                        ALL
                      </button>
                    )}
                  </div>
                  {isInvestmentSell && fifoSellPreview?.error === 'INSUFFICIENT_HOLDINGS' && !errors.quantity && (
                    <div className="field-error" data-testid="sell-oversell-warning" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 3 }}>
                      {fifoSellPreview.message}
                    </div>
                  )}
                  {errors.quantity && <div className="field-error" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 3 }}>{errors.quantity}</div>}
                </div>
                <div className="form-group" style={{ flex: 1, margin: 0, minWidth: 0 }}>
                  <label className="form-label inv-qty-label">NAV / Price (₹)</label>
                  <input
                    ref={unitPriceRef}
                    className={`form-input ${errors.unitPrice ? 'err' : ''}`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck="false"
                    placeholder="0.0000"
                    value={form.unitPrice}
                    onFocus={handleNumberFocus}
                    onClick={handleNumberFocus}
                    onContextMenu={handleNumberContextMenu}
                    onChange={e => handlePriceChange(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); tradeValueRef.current?.focus(); } }}
                  />
                  {errors.unitPrice && <div className="field-error" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 3 }}>{errors.unitPrice}</div>}
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Trade Value (₹)</label>
                <input
                  ref={tradeValueRef}
                  className={`form-input ${errors.tradeValue || errors.amount ? 'err' : ''}`}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck="false"
                  placeholder="0.00"
                  value={form.tradeValue || form.amount}
                  onFocus={handleNumberFocus}
                  onClick={handleNumberFocus}
                  onContextMenu={handleNumberContextMenu}
                  onChange={e => handleTradeValueChange(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if ((form.settlementMode || 'BREAKDOWN') === 'ACTUAL') {
                        actualAmountRef.current?.focus();
                      } else {
                        noteRef.current?.focus();
                      }
                    }
                  }}
                />
                {errors.tradeValue && <div className="field-error" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 3 }}>{errors.tradeValue}</div>}
              </div>

              {/* Always-visible Estimated Charges & Financial Summary (outside Advanced Details) */}
              {(() => {
                const isSellMode = (form.investmentTransactionType || 'BUY') === 'SELL';
                const sumTradeVal = Number(computedSettlement.tradeVal || 0);
                const sumCharges = Number(computedSettlement.charges || 0);
                const sumFifoCost = fifoSellPreview?.valid
                  ? Number(fifoSellPreview.allocatedCostBasis || 0)
                  : Number(computedSettlement.costBasis || 0);
                const sumGrossPnl = Math.round((sumTradeVal - sumFifoCost) * 100) / 100;
                const sumNetPnl = Math.round((sumGrossPnl - sumCharges) * 100) / 100;
                const sumAcqCost = Math.round((sumTradeVal + sumCharges) * 100) / 100;
                const hasFifo = isSellMode && (fifoSellPreview?.valid || sumFifoCost > 0);

                return (
                  <div className="inv-summary-card" data-testid="estimated-charges-summary">
                    <div className="inv-card-header">
                      <span className="inv-card-title">
                        {(form.settlementMode || 'BREAKDOWN') === 'ACTUAL'
                          ? 'Actual Settlement Summary'
                          : (chargesManuallyEdited ? 'Manual Charge Breakdown' : 'Estimated Charges Summary')}
                      </span>
                      {chargesManuallyEdited && (
                        <button
                          type="button"
                          className="inv-restore-btn"
                          data-testid="restore-auto-charges-btn"
                          onClick={handleRestoreAutoCharges}
                        >
                          Restore Auto Estimates
                        </button>
                      )}
                    </div>

                    {isSellMode ? (
                      <div className="inv-summary-sell-rows">
                        <div className="inv-summary-row-3">
                          <div className="inv-metric-box">
                            <span className="inv-metric-lbl">Trade Value</span>
                            <strong className="inv-metric-val num-tabular">₹{sumTradeVal.toFixed(2)}</strong>
                          </div>
                          <div className="inv-metric-box">
                            <span className="inv-metric-lbl">{chargesManuallyEdited ? 'Total Charges' : 'Estimated Charges'}</span>
                            <strong className="inv-metric-val num-tabular">₹{sumCharges.toFixed(2)}</strong>
                          </div>
                          <div className="inv-metric-box">
                            <span className="inv-metric-lbl">Gross P&amp;L</span>
                            <strong className={`inv-metric-val num-tabular ${hasFifo ? (sumGrossPnl >= 0 ? 'inv-pos' : 'inv-neg') : ''}`}>
                              {hasFifo ? `${sumGrossPnl >= 0 ? '+' : ''}₹${sumGrossPnl.toFixed(2)}` : '—'}
                            </strong>
                          </div>
                        </div>
                        <div className="inv-summary-row-2">
                          <div className="inv-metric-box">
                            <span className="inv-metric-lbl">FIFO Cost Basis</span>
                            <strong className="inv-metric-val num-tabular">{hasFifo ? `₹${sumFifoCost.toFixed(2)}` : '—'}</strong>
                          </div>
                          <div className="inv-metric-box">
                            <span className="inv-metric-lbl">Net Realized P&amp;L</span>
                            <strong className={`inv-metric-val num-tabular ${hasFifo ? (sumNetPnl >= 0 ? 'inv-pos' : 'inv-neg') : ''}`}>
                              {hasFifo ? `${sumNetPnl >= 0 ? '+' : ''}₹${sumNetPnl.toFixed(2)}` : '—'}
                            </strong>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="inv-summary-row-3">
                        <div className="inv-metric-box">
                          <span className="inv-metric-lbl">Trade Value</span>
                          <strong className="inv-metric-val num-tabular">₹{sumTradeVal.toFixed(2)}</strong>
                        </div>
                        <div className="inv-metric-box">
                          <span className="inv-metric-lbl">{chargesManuallyEdited ? 'Total Charges' : 'Estimated Charges'}</span>
                          <strong className="inv-metric-val num-tabular">₹{sumCharges.toFixed(2)}</strong>
                        </div>
                        <div className="inv-metric-box">
                          <span className="inv-metric-lbl">Est. Acquisition Cost</span>
                          <strong className="inv-metric-val num-tabular">₹{sumAcqCost.toFixed(2)}</strong>
                        </div>
                      </div>
                    )}
                    {errors.costBasis && <div className="field-error" style={{ color: 'var(--expense)', fontSize: '0.7rem', marginTop: 4 }}>{errors.costBasis}</div>}
                  </div>
                );
              })()}

              {/* 8. SELL-specific: Position Availability & FIFO Lot Preview (side-by-side rows, no duplicate P&L/cost fields) */}
              {(form.investmentTransactionType || 'BUY') === 'SELL' && fifoSellPreview && (
                <div className="inv-availability-card" data-testid="fifo-availability-card">
                  <div className="inv-card-header">
                    <span className="inv-card-title">Position Availability &amp; FIFO Lot Preview</span>
                  </div>
                  <div className="inv-avail-grid">
                    <div className="inv-avail-row">
                      <span className="inv-avail-lbl">Available Quantity</span>
                      <strong data-testid="fifo-available-qty" className={`inv-avail-val num-tabular ${fifoSellPreview.availableQuantityBeforeSale > 0 ? 'inv-pos' : 'inv-neg'}`}>
                        {fifoSellPreview.availableQuantityBeforeSale}
                      </strong>
                    </div>
                    <div className="inv-avail-row">
                      <span className="inv-avail-lbl">Average Acquisition Cost</span>
                      <strong className="inv-avail-val num-tabular">₹{Number(fifoSellPreview.averageAcquisitionCost || 0).toFixed(2)}</strong>
                    </div>
                    <div className="inv-avail-row">
                      <span className="inv-avail-lbl">Remaining Quantity After Sale</span>
                      <strong data-testid="fifo-remaining-qty" className="inv-avail-val num-tabular">{fifoSellPreview.remainingQuantityAfterSale}</strong>
                    </div>
                    <div className="inv-avail-row">
                      <span className="inv-avail-lbl">Remaining Cost After Sale</span>
                      <strong data-testid="fifo-remaining-cost" className="inv-avail-val num-tabular">₹{Number(fifoSellPreview.remainingCostBasisAfterSale || 0).toFixed(2)}</strong>
                    </div>
                  </div>
                </div>
              )}

              {/* 9. Advanced Details Accordion */}
              <div className="advanced-details-accordion">
                <button
                  type="button"
                  className={`advanced-details-header ${form.showAdvanced ? 'expanded' : ''}`}
                  onClick={() => setForm(p => ({ ...p, showAdvanced: !p.showAdvanced }))}
                >
                  <div className="advanced-details-header-left">
                    <svg className="advanced-details-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                    <span className="advanced-details-title">Advanced Details</span>
                  </div>
                  <svg className={`advanced-details-chevron ${form.showAdvanced ? 'open' : ''}`} viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>

                {form.showAdvanced && (
                  <div className="advanced-details-content">
                    {/* Folio & Holding Mode */}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <div className="form-group" style={{ flex: 1, margin: 0 }}>
                        <label className="form-label">Folio Number</label>
                        <input
                          className="form-input"
                          type="text"
                          placeholder="Auto-resolved or blank"
                          value={form.folio || ''}
                          onChange={e => set('folio', e.target.value)}
                        />
                      </div>
                      <div className="form-group" style={{ flex: 1, margin: 0 }}>
                        <label className="form-label">Holding Mode</label>
                        <select
                          className="form-input"
                          value={form.holdingMode || 'DEMAT'}
                          onChange={e => set('holdingMode', e.target.value)}
                        >
                          <option value="DEMAT">DEMAT</option>
                          <option value="PHYSICAL">PHYSICAL</option>
                          <option value="STATEMENT">STATEMENT</option>
                        </select>
                      </div>
                    </div>

                    {/* ISIN */}
                    <div className="form-group" style={{ margin: 0 }}>
                      <label className="form-label">ISIN</label>
                      <input
                        className="form-input"
                        type="text"
                        placeholder="Auto-resolved or blank (e.g. INF247L01AC1)"
                        value={form.securityISIN || ''}
                        onChange={e => set('securityISIN', e.target.value)}
                      />
                    </div>

                    {/* Settlement & Charges Section */}
                    <div style={{
                      marginTop: 4,
                      background: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: 10,
                      padding: '10px 12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ fontSize: '0.74rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                          {(form.investmentTransactionType || 'BUY') === 'BUY' ? '💳 Settlement (Cost Basis)' : '💰 Settlement (Net Proceeds)'}
                        </div>
                        {computedSettlement.charges > 0 && (
                          <span style={{
                            fontSize: '0.68rem',
                            fontWeight: 700,
                            background: 'rgba(255, 183, 77, 0.15)',
                            color: '#ffb74d',
                            padding: '2px 6px',
                            borderRadius: 4
                          }}>
                            Charges: ₹{computedSettlement.charges.toFixed(2)}
                          </span>
                        )}
                      </div>

                      {/* Settlement Mode Toggle */}
                      <div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => handleSettlementModeChange('ACTUAL')}
                            style={{
                              padding: '6px 8px',
                              borderRadius: 'var(--r-md)',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              background: (form.settlementMode || 'ACTUAL') === 'ACTUAL' ? 'rgba(0, 229, 160, 0.15)' : 'var(--bg-input)',
                              color: (form.settlementMode || 'ACTUAL') === 'ACTUAL' ? 'var(--income)' : 'var(--text-muted)',
                              border: '1.5px solid',
                              borderColor: (form.settlementMode || 'ACTUAL') === 'ACTUAL' ? 'var(--income)' : 'var(--border)',
                              cursor: 'pointer'
                            }}
                          >
                            {(form.investmentTransactionType || 'BUY') === 'BUY' ? 'Actual Paid' : 'Actual Received'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSettlementModeChange('BREAKDOWN')}
                            style={{
                              padding: '6px 8px',
                              borderRadius: 'var(--r-md)',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              background: (form.settlementMode || 'ACTUAL') === 'BREAKDOWN' ? 'rgba(99, 179, 237, 0.15)' : 'var(--bg-input)',
                              color: (form.settlementMode || 'ACTUAL') === 'BREAKDOWN' ? 'var(--accent)' : 'var(--text-muted)',
                              border: '1.5px solid',
                              borderColor: (form.settlementMode || 'ACTUAL') === 'BREAKDOWN' ? 'var(--accent)' : 'var(--border)',
                              cursor: 'pointer'
                            }}
                          >
                            Charge Breakdown
                          </button>
                        </div>
                      </div>

                      {/* ACTUAL Mode Input */}
                      {(form.settlementMode || 'ACTUAL') === 'ACTUAL' && (
                        <div className="form-group" style={{ margin: 0 }}>
                          <label className="form-label" style={{ fontSize: '0.68rem' }}>
                            {(form.investmentTransactionType || 'BUY') === 'BUY' ? 'Actual Paid (₹)' : 'Actual Received (₹)'}
                          </label>
                          <input
                            ref={actualAmountRef}
                            className="form-input"
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            autoCorrect="off"
                            spellCheck="false"
                            placeholder={form.tradeValue || form.amount || '0.00'}
                            value={form.actualAmount}
                            onFocus={handleNumberFocus}
                            onClick={handleNumberFocus}
                            onContextMenu={handleNumberContextMenu}
                            onChange={e => handleActualAmountChange(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); noteRef.current?.focus(); } }}
                          />
                        </div>
                      )}

                      {/* Charge Breakdown Inputs */}
                      {(form.settlementMode || 'ACTUAL') === 'BREAKDOWN' && (
                        <div style={{ borderTop: '1px dashed var(--border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 12 }}>
                          {/* Group 1: Platform Charges */}
                          <div style={{
                            padding: '10px 12px',
                            borderRadius: 'var(--r-md)',
                            background: 'rgba(255, 255, 255, 0.02)',
                            border: '1px solid var(--border)'
                          }}>
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              marginBottom: 8,
                              paddingBottom: 4,
                              borderBottom: '1px solid var(--border)'
                            }}>
                              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                🏢 Platform Charges
                              </span>
                              <span style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--accent)' }}>
                                Subtotal: {formatINR(platformChargesSubtotal, 2)}
                              </span>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>Brokerage (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.brokerageCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('brokerageCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>Groww DP Charges (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.dpCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('dpCharges', e.target.value)}
                                />
                              </div>
                            </div>
                          </div>

                          {/* Group 2: Government & Regulatory Charges */}
                          <div style={{
                            padding: '10px 12px',
                            borderRadius: 'var(--r-md)',
                            background: 'rgba(255, 255, 255, 0.02)',
                            border: '1px solid var(--border)'
                          }}>
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              marginBottom: 8,
                              paddingBottom: 4,
                              borderBottom: '1px solid var(--border)'
                            }}>
                              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                🏛️ Government & Regulatory Charges
                              </span>
                              <span style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--accent)' }}>
                                Subtotal: {formatINR(govtChargesSubtotal, 2)}
                              </span>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>STT (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.sttCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('sttCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>Exchange Charges (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.exchangeCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('exchangeCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>SEBI Fee (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.sebiCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('sebiCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>Stamp Duty (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.stampDutyCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('stampDutyCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>CDSL DP Charges (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.cdslCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('cdslCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>GST (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.gstCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('gstCharges', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="form-label" style={{ fontSize: '0.62rem', marginBottom: 2 }}>Other Charges (₹)</label>
                                <input
                                  className="form-input"
                                  type="text"
                                  inputMode="decimal"
                                  placeholder="0.00"
                                  style={{ fontSize: '0.74rem', padding: '4px 6px' }}
                                  value={form.otherCharges}
                                  onFocus={handleNumberFocus}
                                  onClick={handleNumberFocus}
                                  onContextMenu={handleNumberContextMenu}
                                  onChange={e => handleChargeChange('otherCharges', e.target.value)}
                                />
                              </div>
                            </div>
                          </div>

                          {/* Total Charges Summary Bar */}
                          <div style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 12px',
                            borderRadius: 'var(--r-md)',
                            background: 'var(--bg-card)',
                            border: '1px solid var(--border)'
                          }}>
                            <span style={{ fontSize: '0.76rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                              Total Charges
                            </span>
                            <span style={{ fontSize: '0.85rem', fontWeight: 800, color: 'var(--expense)' }}>
                              {formatINR(totalCharges, 2)}
                            </span>
                          </div>

                          <div style={{ marginTop: 2, display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                            <button
                              type="button"
                              onClick={handleRecalculateCharges}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                padding: '5px 10px',
                                borderRadius: 'var(--r-sm)',
                                fontSize: '0.72rem',
                                fontWeight: 600,
                                background: 'var(--bg-input)',
                                color: 'var(--text-secondary)',
                                border: '1px solid var(--border)',
                                cursor: 'pointer'
                              }}
                            >
                              <span>↻ Recalculate Charges</span>
                            </button>
                            <span style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                              Recalculate only if you want FinMan to estimate the charges.
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Row 1: Date + Time */}
              <div className="form-group date-time-group">
                <label className="form-label">Date</label>
                <div className="date-time-row">
                  <div className="date-time-inputs">
                    <input className={`form-input ${errors.date ? 'err' : ''}`} type="date" value={form.date} onChange={e => set('date', e.target.value)} onFocus={() => setPickerState(null)} />
                    <input className="form-input" type="time" value={form.time} onChange={e => set('time', e.target.value)} onFocus={() => setPickerState(null)} />
                  </div>
                  {canShowRecurring && (
                    <button type="button" className="recurring-button" onClick={() => setShowRecurring(true)}>
                      <span>{recurringConfig ? (recurringConfig.type === 'instalment' ? '📋' : '🔁') : '🔁'}</span>
                      <span>{recurringConfig ? (recurringConfig.type === 'instalment' ? 'Instalment' : 'Repeat') : (isEdit ? 'Convert' : 'Rep/Inst')}</span>
                    </button>
                  )}
                </div>
              </div>
              {/* Recurring summary for selected config */}
              {canShowRecurring && recurringConfig && (
                <div className="recurring-summary">
                  <span>
                    {recurringConfig.type === 'instalment'
                      ? `📋 ${isEdit ? 'Convert to Instalment' : 'Instalment'} · ${recurringConfig.totalDays} days · ${recurringConfig.scheduleMode === 'start_of_month' ? 'Start of month' : 'On the day'}`
                      : `🔁 ${isEdit ? 'Convert to Repeat' : 'Repeat'} ${recurringConfig.frequency} · ${recurringConfig.scheduleMode === 'start_of_month' ? 'Start of month' : 'On date'}`}
                  </span>
                  <button type="button" onClick={() => setRecurringConfig(null)} className="recurring-clear">✕</button>
                </div>
              )}

              {/* Row 2: Account(s) */}
              {isTransfer ? (
                <>
                  {/* FROM Row */}
                  <div className="form-group account-subacct-group">
                    <label className="form-label">From</label>
                    <div className={`account-subacct-wrap ${fromAcctObj && getSortedSubs(fromAcctObj).length > 0 ? 'has-sub' : ''}`}>
                      <PickerFieldFR ref={fromRef} setPickerState={setPickerState} label="From" hideLabel value={form.fromAccount} placeholder="Select account"
                        error={errors.fromAccount} items={accountList} recent={recentAccounts}
                        onSelect={v => {
                          const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
                          const subs = getSortedSubs(matched);
                          const nextSub = subs.length > 0 ? (subs.includes(form.fromSubAccount) ? form.fromSubAccount : '') : '';
                          setForm(p => ({ ...p, fromAccount: v, fromSubAccount: nextSub }));
                          if (pickerState && pickerState.type === 'fromsubaccount' && nextSub === '') setPickerState(null);
                          goNextEmpty({ key: 'fromAccount', val: v, fromSubAccount: nextSub });
                        }}
                        onAfterSelect={() => setPickerState(null)}
                        onReorder={() => setReorderScreen('accounts')}
                        active={pickerState && pickerState.type === 'from'} />
                      {fromAcctObj && getSortedSubs(fromAcctObj).length > 0 && (
                        <PickerFieldFR ref={fromSubAccountRef} setPickerState={setPickerState} label="From Sub Account" hideLabel value={form.fromSubAccount} placeholder="Sub Account"
                          items={getSortedSubs(fromAcctObj)}
                          onSelect={v => { set('fromSubAccount', v); goNextEmpty({ key: 'fromSubAccount', val: v }); }}
                          onAfterSelect={() => setPickerState(null)}
                          active={pickerState && (pickerState.label === 'From Sub Account' || pickerState.type === 'fromsubaccount')} />
                      )}
                    </div>
                  </div>

                  {/* TO Row */}
                  <div className="form-group account-subacct-group">
                    <div className="form-label-with-action">
                      <label className="form-label">To</label>
                      <button type="button" className="swap-btn-icon" title="Swap From and To"
                        onClick={() => {
                          setForm(p => {
                            const newFromAcct = p.toAccount || '';
                            const newToAcct = p.fromAccount || '';
                            const fromMatched = (accounts || []).find(a => (a.name || '').toLowerCase() === newFromAcct.toLowerCase()) || { name: newFromAcct, subAccounts: [] };
                            const fromSubs = getSortedSubs(fromMatched);
                            const newFromSub = fromSubs.includes(p.toSubAccount) ? p.toSubAccount : '';

                            const toMatched = (accounts || []).find(a => (a.name || '').toLowerCase() === newToAcct.toLowerCase()) || { name: newToAcct, subAccounts: [] };
                            const toSubs = getSortedSubs(toMatched);
                            const newToSub = toSubs.includes(p.fromSubAccount) ? p.fromSubAccount : '';

                            return {
                              ...p,
                              fromAccount: newFromAcct,
                              fromSubAccount: newFromSub,
                              toAccount: newToAcct,
                              toSubAccount: newToSub,
                            };
                          });
                          setPickerState(null);
                        }}>
                        ⇅
                      </button>
                    </div>
                    <div className={`account-subacct-wrap ${toAcctObj && getSortedSubs(toAcctObj).length > 0 ? 'has-sub' : ''}`}>
                      <PickerFieldFR ref={toRef} setPickerState={setPickerState} label="To" hideLabel value={form.toAccount} placeholder="Select account"
                        error={errors.toAccount} items={accountList} recent={recentAccounts}
                        onSelect={v => {
                          const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
                          const subs = getSortedSubs(matched);
                          const nextSub = subs.length > 0 ? (subs.includes(form.toSubAccount) ? form.toSubAccount : '') : '';
                          setForm(p => ({ ...p, toAccount: v, toSubAccount: nextSub }));
                          if (pickerState && pickerState.type === 'tosubaccount' && nextSub === '') setPickerState(null);
                          goNextEmpty({ key: 'toAccount', val: v, toSubAccount: nextSub });
                        }}
                        onAfterSelect={() => setPickerState(null)}
                        onReorder={() => setReorderScreen('accounts')}
                        active={pickerState && pickerState.type === 'to'} />
                      {toAcctObj && getSortedSubs(toAcctObj).length > 0 && (
                        <PickerFieldFR ref={toSubAccountRef} setPickerState={setPickerState} label="To Sub Account" hideLabel value={form.toSubAccount} placeholder="Sub Account"
                          items={getSortedSubs(toAcctObj)}
                          onSelect={v => { set('toSubAccount', v); goNextEmpty({ key: 'toSubAccount', val: v }); }}
                          onAfterSelect={() => setPickerState(null)}
                          active={pickerState && (pickerState.label === 'To Sub Account' || pickerState.type === 'tosubaccount')} />
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className="form-group account-subacct-group">
                  <label className="form-label">Account</label>
                  <div className={`account-subacct-wrap ${selectedAcctObj && getSortedSubs(selectedAcctObj).length > 0 ? 'has-sub' : ''}`}>
                    <PickerFieldFR setPickerState={setPickerState} ref={accountRef} label="Account" hideLabel value={form.account} placeholder="Select account"
                      error={errors.account} items={accountList} recent={recentAccounts}
                      onSelect={v => {
                        const matched = (accounts || []).find(a => (a.name || '').toLowerCase() === (v || '').toLowerCase()) || { name: v, subAccounts: [] };
                        const subs = getSortedSubs(matched);
                        const nextSub = subs.length > 0 ? (subs.includes(form.subAccount) ? form.subAccount : '') : '';
                        setForm(p => ({ ...p, account: v, subAccount: nextSub }));
                        if (pickerState && pickerState.type === 'subaccount' && nextSub === '') setPickerState(null);
                        goNextEmpty({ key: 'account', val: v, subAccount: nextSub });
                      }}
                      onAfterSelect={() => setPickerState(null)}
                      onReorder={() => setReorderScreen('accounts')}
                      active={pickerState && pickerState.type === 'account'} />
                    {selectedAcctObj && getSortedSubs(selectedAcctObj).length > 0 && (
                      <PickerFieldFR setPickerState={setPickerState} ref={subAccountRef} label="Sub Account" hideLabel value={form.subAccount} placeholder="Sub Account"
                        items={getSortedSubs(selectedAcctObj)}
                        onSelect={v => { set('subAccount', v); goNextEmpty({ key: 'subAccount', val: v }); }}
                        onAfterSelect={() => setPickerState(null)}
                        active={pickerState && (pickerState.label === 'Sub Account' || pickerState.type === 'subaccount')} />
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Row 3: Category + Subcategory (hidden when isTransfer or isInvestmentTrade) */}
          {!isTransfer && !isSplit && !isInvMode && (
            <div className="form-group category-subcat-group">
              <label className="form-label">Category</label>
              <div className={`category-subcat-wrap ${availSubs && availSubs.length > 0 ? 'has-sub' : ''}`}>
                <PickerFieldFR setPickerState={setPickerState} ref={categoryRef} label="Category" value={form.category} placeholder="Select category"
                  hideLabel
                  error={errors.category} items={availCats} recent={recentCats}
                  onSelect={v => {
                    set('category', v);
                    const freshSubs = (categories?.[v]?.subcategories || []).filter(s => s && s !== 'Default');
                    afterCategory(v, freshSubs);
                  }}
                  onAfterSelect={() => setPickerState(null)}
                  onReorder={() => setReorderScreen('categories')}
                  active={pickerState && pickerState.type === 'category'} />
                {availSubs && availSubs.length > 0 && (
                  <SubcatFieldFR setPickerState={setPickerState} ref={subcatRef} value={form.subcategory} items={availSubs}
                    hideLabel
                    recent={recentSubs}
                    onChange={v => set('subcategory', v)}
                    onAfterSelect={() => goNextEmpty()}
                    active={pickerState && pickerState.type === 'subcategory'} />
                )}
              </div>
            </div>
          )}

          {/* Row 4: Amount for Non-Investment Transactions */}
          {!isInvMode && (
            <div className="form-group">
              <label className="form-label">{isTransfer ? 'Amount' : 'Amount'}</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <div style={{ position: 'relative', flex: 1, display: 'flex', alignItems: 'center' }}>
                  <span style={{ position: 'absolute', left: 10, fontSize: '0.9rem', color: 'var(--text-muted)', pointerEvents: 'none', zIndex: 1 }}>₹</span>
                  <input ref={amountRef}
                    className={`form-input ${errors.amount ? 'err' : ''}`}
                    style={{ paddingLeft: 24 }}
                    type="text" inputMode="decimal" pattern="^-?[0-9]*([.,][0-9]+)?"
                    autoComplete="off" autoCorrect="off" spellCheck="false"
                    placeholder="0"
                    onFocus={handleNumberFocus}
                    onClick={handleNumberFocus}
                    onContextMenu={handleNumberContextMenu}
                    value={form.amount} onChange={e => set('amount', cleanNumericInput(e.target.value))}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); noteRef.current?.focus(); } }} />
                </div>
                {!isTransfer && !isInvMode && (!isEdit || !isInstalmentEdit) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!isSplit) {
                        setIsSplit(true);
                        setTimeout(() => {
                          openSplitCategoryPicker(0);
                        }, 100);
                      } else {
                        setIsSplit(false);
                      }
                    }}
                  style={{
                    padding: '8px 12px',
                    borderRadius: 12,
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    border: `1.5px solid ${isSplit ? 'var(--accent)' : 'var(--border)'}`,
                    background: isSplit ? 'rgba(0, 229, 160, 0.12)' : 'var(--bg-card)',
                    color: isSplit ? 'var(--accent)' : 'var(--text-secondary)',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  ⚡ {isSplit ? 'Split Active' : 'Split'}
                </button>
              )}
            </div>
            {errors.amount && <div className="field-error">{errors.amount}</div>}
            {isInstalmentEdit && instalmentStats && (
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                marginTop: 6,
                fontSize: '0.74rem',
                fontWeight: 600,
                color: 'var(--text-muted)',
              }}>
                <span>Balance: <strong style={{ color: '#ffb74d' }}>{formatINR(instalmentStats.balanceRemaining)}</strong></span>
                <span style={{ opacity: 0.35 }}>·</span>
                <span>Total: <strong style={{ color: 'var(--accent)' }}>{formatINR(instalmentStats.totalAmount)}</strong></span>
              </div>
            )}
          </div>
        )}

          {/* Split Allocation Section */}
          {isSplit && !isTransfer && (
            <div style={{ background: 'var(--bg-card2)', border: '1px solid var(--border)', borderRadius: 14, padding: 12, marginBottom: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 800 }}>⚡ Split Breakdown</span>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: splitRemaining === 0 ? 'var(--income)' : 'var(--expense)' }}>
                  {splitRemaining === 0 ? '✓ Fully Balanced' : `Remaining: ₹${splitRemaining}`}
                </span>
              </div>
              {errors.splits && <div className="field-error" style={{ marginBottom: 10 }}>{errors.splits}</div>}

              {splits.map((s, idx) => (
                <div key={s.id} style={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 12, padding: 10, marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.7rem', fontWeight: 800, color: 'var(--text-muted)' }}>SPLIT #{idx + 1}</span>
                    {splits.length > 2 && (
                      <button
                        type="button"
                        onClick={() => setSplits(prev => prev.filter((_, i) => i !== idx))}
                        style={{ background: 'none', border: 'none', color: 'var(--expense)', cursor: 'pointer', fontSize: '0.72rem', fontWeight: 700 }}
                      >
                        Remove ✕
                      </button>
                    )}
                  </div>

                  {/* Category & Subcategory chip selectors */}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      ref={el => splitCategoryRefs.current[idx] = el}
                      onClick={() => openSplitCategoryPicker(idx)}
                      style={{
                        flex: 1, padding: '8px 10px', borderRadius: 10, background: 'var(--bg-base)',
                        border: `1px solid ${!s.category && errors.splits ? 'var(--expense)' : 'var(--border)'}`,
                        color: s.category ? 'var(--text-primary)' : 'var(--text-muted)',
                        fontSize: '0.78rem', fontWeight: 700, textAlign: 'left', display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                      }}
                    >
                      <span>{s.category || 'Select Category'}</span>
                      <span style={{ fontSize: '0.65rem' }}>▼</span>
                    </button>

                    {s.category && (categories?.[s.category]?.subcategories || []).filter(sub => sub && sub !== 'Default').length > 0 && (
                      <button
                        type="button"
                        ref={el => splitSubcatRefs.current[idx] = el}
                        onClick={() => openSplitSubcategoryPicker(idx)}
                        style={{
                          flex: 1, padding: '8px 10px', borderRadius: 10, background: 'var(--bg-base)',
                          border: '1px solid var(--border)',
                          color: s.subcategory ? 'var(--text-primary)' : 'var(--text-muted)',
                          fontSize: '0.78rem', fontWeight: 700, textAlign: 'left', display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                        }}
                      >
                        <span>{s.subcategory || 'Subcategory'}</span>
                        <span style={{ fontSize: '0.65rem' }}>▼</span>
                      </button>
                    )}
                  </div>

                  {/* Amount & Note in split row */}
                  <div style={{ display: 'flex', gap: 6, position: 'relative' }}>
                    <div style={{ position: 'relative', width: '38%' }}>
                      <span style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', fontSize: '0.8rem', color: 'var(--text-muted)' }}>₹</span>
                      <input
                        type="text"
                        ref={el => splitAmountRefs.current[idx] = el}
                        inputMode="decimal"
                        autoComplete="off"
                        autoCorrect="off"
                        spellCheck="false"
                        placeholder="Amount"
                        className="form-input"
                        style={{ paddingLeft: 22, fontSize: '0.8rem', padding: '6px 8px 6px 20px' }}
                        value={s.amount}
                        onFocus={handleNumberFocus}
                        onClick={handleNumberFocus}
                        onContextMenu={handleNumberContextMenu}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            splitNoteRefs.current[idx]?.focus();
                          }
                        }}
                        onChange={e => {
                          const val = cleanNumericInput(e.target.value);
                          setSplits(prev => {
                            const next = prev.map((item, i) => i === idx ? { ...item, amount: val } : item);
                            const total = next.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0);
                            set('amount', String(total));
                            return next;
                          });
                        }}
                      />
                    </div>

                    <div style={{ position: 'relative', flex: 1 }}>
                      <input
                        type="text"
                        ref={el => splitNoteRefs.current[idx] = el}
                        placeholder="Note (e.g. Vegetables)"
                        className="form-input"
                        style={{ width: '100%', fontSize: '0.8rem', padding: '6px 10px' }}
                        value={s.note}
                        onKeyDown={e => {
                          if (splitNoteSugs.length > 0) {
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              setSplitSelectedNoteIdx(prev => Math.min(prev + 1, splitNoteSugs.length - 1));
                              return;
                            }
                            if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              setSplitSelectedNoteIdx(prev => Math.max(prev - 1, 0));
                              return;
                            }
                            if (e.key === 'Enter') {
                              if (splitSelectedNoteIdx >= 0 && splitSelectedNoteIdx < splitNoteSugs.length) {
                                e.preventDefault();
                                const selected = splitNoteSugs[splitSelectedNoteIdx];
                                const label = typeof selected === 'object' ? selected.note : selected;
                                setSplits(prev => prev.map((part, i) => i === idx ? { ...part, note: label } : part));
                                setSplitNoteFocusedIdx(null);
                                setSplitNoteSugs([]);
                                setSplitSelectedNoteIdx(-1);
                                setTimeout(() => splitDescriptionRefs.current[idx]?.focus(), 50);
                                return;
                              }
                              e.preventDefault();
                              setSplitNoteSugs([]);
                              setSplitSelectedNoteIdx(-1);
                              splitDescriptionRefs.current[idx]?.focus();
                              return;
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              setSplitNoteSugs([]);
                              setSplitSelectedNoteIdx(-1);
                              return;
                            }
                          } else {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              splitDescriptionRefs.current[idx]?.focus();
                            }
                          }
                        }}
                        onFocus={() => {
                          setSplitSelectedNoteIdx(-1);
                          setSplitNoteFocusedIdx(idx);
                          setSplitNoteSugs(getRecentAndMostUsedNotes(form.type, s.category));
                        }}
                        onBlur={() => {
                          setTimeout(() => {
                            setSplitNoteFocusedIdx(null);
                            setSplitNoteSugs([]);
                            setSplitSelectedNoteIdx(-1);
                          }, 200);
                        }}
                        onChange={e => {
                          const val = e.target.value;
                          setSplitSelectedNoteIdx(-1);
                          setSplits(prev => prev.map((item, i) => i === idx ? { ...item, note: val } : item));
                          const norm = normalizeSuggestionQuery(val);
                          const allSugs = getRecentAndMostUsedNotes(form.type, s.category);
                          if (!norm) {
                            setSplitNoteSugs(allSugs);
                          } else {
                            const q = norm.toLowerCase();
                            setSplitNoteSugs(allSugs.filter(n => {
                              const noteStr = typeof n === 'object' ? n.note : n;
                              return noteStr.toLowerCase().includes(q);
                            }));
                          }
                        }}
                      />
                      {splitNoteFocusedIdx === idx && splitNoteSugs.length > 0 && (
                        <div className="note-sug-list" style={{ position: 'absolute', left: 0, right: 0, top: '100%', zIndex: 10, maxHeight: 150, overflowY: 'auto' }}>
                          {splitNoteSugs.map((item, sugIdx) => {
                            const isObj = typeof item === 'object';
                            const label = isObj ? item.note : item;
                            const icon = isObj ? (item.type === 'most_used' ? '🔥' : '🕒') : null;
                            return (
                              <div
                                key={label}
                                ref={el => { if (sugIdx === splitSelectedNoteIdx && el) el.scrollIntoView({ block: 'nearest' }); }}
                                className={`note-sug-item ${sugIdx === splitSelectedNoteIdx ? 'selected' : ''}`}
                                onMouseDown={() => {
                                  setSplits(prev => prev.map((part, i) => i === idx ? { ...part, note: label } : part));
                                  setSplitNoteFocusedIdx(null);
                                  setSplitNoteSugs([]);
                                  setSplitSelectedNoteIdx(-1);
                                  setTimeout(() => {
                                    splitDescriptionRefs.current[idx]?.focus();
                                  }, 50);
                                }}
                                style={{ display: 'flex', alignItems: 'center', fontSize: '0.78rem', padding: '6px 10px' }}
                              >
                                {icon && <span style={{ marginRight: 6, fontSize: '0.7rem' }}>{icon}</span>}
                                <span>{label}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Split Description */}
                  <div style={{ position: 'relative', width: '100%' }}>
                    <input
                      type="text"
                      ref={el => splitDescriptionRefs.current[idx] = el}
                      placeholder="Description (optional)"
                      className="form-input"
                      style={{ width: '100%', fontSize: '0.8rem', padding: '6px 10px' }}
                      value={s.description || ''}
                      autoComplete="on"
                      autoCorrect="on"
                      spellCheck="true"
                      onChange={e => {
                        const val = e.target.value;
                        setSplits(prev => prev.map((item, i) => i === idx ? { ...item, description: val } : item));
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (idx + 1 < splits.length) {
                            openSplitCategoryPicker(idx + 1);
                          }
                        }
                      }}
                    />
                  </div>
                </div>
              ))}

              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10 }}>
                <button
                  type="button"
                  onClick={() => {
                    const nextIdx = splits.length;
                    setSplits(prev => [...prev, { id: 's' + (prev.length + 1), category: '', subcategory: '', amount: '', note: '', description: '' }]);
                    setTimeout(() => {
                      openSplitCategoryPicker(nextIdx);
                    }, 60);
                  }}
                  style={{ background: 'none', border: 'none', color: 'var(--accent)', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}
                >
                  + Add Split Part
                </button>
                {splitRemaining > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSplits(prev => {
                        const next = [...prev];
                        const last = next[next.length - 1];
                        if (last && (!last.amount || parseFloat(last.amount) === 0)) {
                          last.amount = String(splitRemaining);
                          setTimeout(() => {
                            if (!last.category) {
                              openSplitCategoryPicker(next.length - 1);
                            } else {
                              splitAmountRefs.current[next.length - 1]?.focus();
                            }
                          }, 60);
                        } else {
                          const nextIdx = next.length;
                          next.push({ id: 's' + (next.length + 1), category: '', subcategory: '', amount: String(splitRemaining), note: '', description: '' });
                          setTimeout(() => {
                            openSplitCategoryPicker(nextIdx);
                          }, 60);
                        }
                        return next;
                      });
                    }}
                    style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: '0.74rem', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Auto-Fill Remaining (₹{splitRemaining})
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Row 5: Note (hidden when isSplit or isInvMode) */}
          {!isSplit && !isInvMode && (
            <div className="form-group">
              <label className="form-label">Note</label>
              <div style={{ position: 'relative', flex: 1 }}>
                <input ref={el => { textInputRef(el); noteRef.current = el; }} className="form-input" type="text" value={form.note}
                  style={{ paddingRight: (form.note || noteFocused) ? '30px' : undefined }}
                  autoComplete="on" autoCorrect="on" spellCheck="true" autoCapitalize="sentences"
                  onChange={e => handleNoteChange(e.target.value)}
                  onFocus={handleNoteFocus}
                  onBlur={() => { setNoteFocused(false); setTimeout(() => setNoteSugs([]), 180); }}
                  onKeyDown={e => handleNoteKeyDown(e, false)}
                />
                {noteFocused && (
                  <button type="button" onMouseDown={e => { e.preventDefault(); set('note', ''); setNoteSugs([]); setSelectedNoteIdx(-1); setNoteFocused(false); }}
                    style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.8rem', lineHeight: 1, padding: '4px', borderRadius: '50%', zIndex: 1 }}>✕</button>
                )}
                {noteSugs.length > 0 && (
                  <div className="note-sug-list">
                    {noteSugs.map((s, idx) => {
                      const isObj = typeof s === 'object';
                      const label = isObj ? s.note : s;
                      const icon = isObj ? (s.type === 'most_used' ? '🔥' : '🕒') : null;
                      return (
                        <div
                          key={label}
                          ref={el => { if (idx === selectedNoteIdx && el) el.scrollIntoView({ block: 'nearest' }); }}
                          className={`note-sug-item ${idx === selectedNoteIdx ? 'selected' : ''}`}
                          onMouseDown={() => { set('note', label); setNoteSugs([]); setSelectedNoteIdx(-1); setTimeout(() => descriptionRef.current?.focus(), 150); }}
                          style={{ display: 'flex', alignItems: 'center' }}
                        >
                          {icon && <span className="note-sug-icon" style={{ marginRight: 8, fontSize: '0.75rem' }}>{icon}</span>}
                          <span className="note-sug-text">{label}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Description Section (hidden when isSplit or showDescription is false) */}
          {!isSplit && (showDescription !== false) && (
            <div className="description-section">
              <div className="form-group">
                <textarea ref={el => { textInputRef(el); descriptionRef.current = el; }} className="form-input" rows={1} value={form.description}
                  autoComplete="on" autoCorrect="on" spellCheck="true" autoCapitalize="sentences"
                  onFocus={() => setPickerState(null)}
                  onInput={e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 220) + 'px'; }}
                  onChange={e => set('description', e.target.value)} placeholder='Description' />
              </div>
            </div>
          )}

          <div className="form-actions" style={{ display: 'flex', gap: '10px', marginBottom: 14 }}>
            <button className="btn btn-primary btn-lg" style={{ flex: 2 }} onClick={() => handleSave(false)} disabled={saving || isInvestmentQtyInvalid}>
              {saving ? 'Saving…' : isEdit ? (recurringConfig?.type === 'instalment' ? 'Convert to Instalment' : recurringConfig?.type === 'repeat' ? 'Convert to Repeat' : 'Update') : (isCopy ? 'Copy' : 'Save')}
            </button>
            {!isEdit && onSaveAndContinue && (
              <button className="btn btn-secondary btn-lg" style={{ flex: 1 }} onClick={() => handleSave(true)} disabled={saving || isInvestmentQtyInvalid}>
                {saving ? 'Saving…' : 'Continue'}
              </button>
            )}
          </div>

          {/* Tags Accordion */}
          <div className="tags-accordion-container" style={{ marginBottom: 14, width: '100%' }}>
            <button
              type="button"
              className="tags-accordion-header"
              onClick={() => setIsTagsExpanded(prev => !prev)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                background: 'var(--bg-card2)',
                border: '1px solid var(--border)',
                borderRadius: isTagsExpanded ? '12px 12px 0 0' : '12px',
                padding: '10px 14px',
                cursor: 'pointer',
                transition: 'border-radius 0.15s ease'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 800, color: 'var(--text-primary)' }}>🏷️ Tags</span>
                {selectedTagsCount > 0 && (
                  <span style={{
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    background: 'rgba(0, 229, 160, 0.15)',
                    color: 'var(--accent)',
                    padding: '2px 8px',
                    borderRadius: 10
                  }}>
                    {selectedTagsCount} selected
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                <span>{isTagsExpanded ? 'Hide' : 'Add / View'}</span>
                <span style={{ fontSize: '0.65rem' }}>{isTagsExpanded ? '▲' : '▼'}</span>
              </div>
            </button>

            {isTagsExpanded && (
              <div className="tags-accordion-body" style={{
                background: 'var(--bg-card2)',
                border: '1px solid var(--border)',
                borderTop: 'none',
                borderRadius: '0 0 12px 12px',
                padding: '10px 14px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8
              }}>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>
                  Type #tag in note or tap chips below:
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, width: '100%' }}>
                  {allAvailableTags.map(tag => {
                    const currentTags = getUserFacingTags(form.tags || '');
                    const isSelected = currentTags.some(t => t.toLowerCase() === tag.toLowerCase()) ||
                      ((form.note || '') + ' ' + (form.description || '')).toLowerCase().includes(tag.toLowerCase());
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          let nextTags;
                          if (isSelected) {
                            nextTags = currentTags.filter(t => t.toLowerCase() !== tag.toLowerCase());
                          } else {
                            nextTags = [...currentTags, tag];
                          }
                          set('tags', nextTags.join(', '));
                        }}
                        style={{
                          padding: '5px 12px',
                          borderRadius: 14,
                          fontSize: '0.74rem',
                          fontWeight: isSelected ? 800 : 500,
                          border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
                          background: isSelected ? 'rgba(0, 229, 160, 0.15)' : 'var(--bg-card)',
                          color: isSelected ? 'var(--accent)' : 'var(--text-muted)',
                          cursor: 'pointer',
                          transition: 'all 0.12s ease',
                        }}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Receipt & Warranty Section (Expense, Income, Transfer only — not Investment) */}
          {!isInvMode && (
            <div style={{
              background: 'var(--bg-card2)', borderRadius: 12, border: '1px solid var(--border)',
              padding: 12, display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)' }}>
                  🧾 Receipt &amp; 🛡️ Warranty (Optional)
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: 'none' }}
                  onChange={handleImageUpload}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    background: 'rgba(0, 229, 160, 0.15)', border: '1px solid var(--accent)',
                    color: 'var(--accent)', padding: '4px 10px', borderRadius: 8, fontSize: '0.7rem',
                    fontWeight: 700, cursor: 'pointer'
                  }}
                >
                  {form.receipt_image ? '📷 Replace Bill' : '📷 Attach Bill'}
                </button>
              </div>

              {/* Receipt Preview if uploaded */}
              {form.receipt_image && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-base)', padding: 6, borderRadius: 8 }}>
                  <img
                    src={form.receipt_image}
                    alt="Receipt Preview"
                    onClick={() => setViewingReceipt(true)}
                    style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 6, cursor: 'pointer' }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--income)' }}>Bill Photo Attached ✓</div>
                    <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)', cursor: 'pointer' }} onClick={() => setViewingReceipt(true)}>
                      Tap image to zoom
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => set('receipt_image', '')}
                    style={{ background: 'none', border: 'none', color: 'var(--expense)', fontSize: '0.75rem', cursor: 'pointer', padding: 4 }}
                  >
                    ✕ Remove
                  </button>
                </div>
              )}

              {/* Warranty Expiry Date & Serial No */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: 2 }}>
                    Warranty Expiry
                  </label>
                  <input
                    type="date"
                    className="form-input"
                    style={{ fontSize: '0.75rem', padding: '4px 6px' }}
                    value={form.warranty_expiry}
                    onChange={e => set('warranty_expiry', e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: 2 }}>
                    Invoice / Serial No.
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    style={{ fontSize: '0.75rem', padding: '4px 6px' }}
                    placeholder="e.g. INV-9281"
                    value={form.serial_no}
                    onChange={e => set('serial_no', e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}
          <div style={{ height: 16 }} />
        </div>

        {/* Inline Picker Room */}
        {pickerState && (
          <div className="picker-room">
            {pickerState.type === 'subcategory' || (pickerState.type && pickerState.type.startsWith('split-sub-')) ? (
              <SubcategoryPickerInline
                items={pickerState.items}
                recent={pickerState.recent}
                value={pickerState.value}
                onSelect={pickerState.onSelect}
                onClose={() => setPickerState(null)}
              />
            ) : (
              <PickerSheetInline
                label={pickerState.label}
                items={pickerState.items}
                recent={pickerState.recent}
                value={pickerState.value}
                onSelect={pickerState.onSelect}
                onClose={() => setPickerState(null)}
                exclude={pickerState.exclude}
                onReorder={pickerState.onReorder}
              />
            )}
          </div>
        )}
      </div>

      {/* Inline reorder overlay — keeps AddTransaction mounted */}
      <ReorderOverlay screen={reorderScreen} onClose={() => setReorderScreen(null)} />
      {/* Recurring sheet */}
      {showRecurring && (
        <RecurringSheet
          isExpense={form.type === 'Expense'}
          startDate={form.date}
          onClose={() => setShowRecurring(false)}
          onSave={cfg => { setRecurringConfig(cfg); setShowRecurring(false); }}
        />
      )}

      {/* SMS Paste & Parse Sheet */}
      {smsModal && (
        <>
          <div className="overlay" onClick={() => setSmsModal(false)} />
          <div className="bottom-sheet" style={{ paddingBottom: 'calc(var(--safe-bottom) + 16px)' }}>
            <div className="sheet-handle" />
            <div style={{ fontSize: '1rem', fontWeight: 800, marginBottom: 4 }}>
              ⚡ Paste Bank SMS or UPI Alert
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: 12 }}>
              Paste any transaction notification from HDFC, SBI, ICICI, Axis, PayTM, GPay, etc. to auto-fill amount, type, account, and merchant.
            </div>
            <textarea
              className="form-input"
              style={{ minHeight: 80, fontSize: '0.82rem', marginBottom: 14, background: 'var(--bg-card2)', borderRadius: 8, padding: 10 }}
              placeholder="e.g. Rs 450.00 debited from A/c ending 1234 on 08-Aug at Swiggy via UPI..."
              value={smsInputText}
              onChange={e => setSmsInputText(e.target.value)}
            />
            <button
              className="btn btn-primary btn-full"
              disabled={!smsInputText.trim()}
              onClick={() => handlePasteAndParseSMS(smsInputText)}
            >
              Parse &amp; Auto-Fill Form
            </button>
          </div>
        </>
      )}

      {/* Receipt Fullscreen Zoom Viewer */}
      {viewingReceipt && form.receipt_image && (
        <ReceiptViewer
          receiptUrl={form.receipt_image}
          title={form.note || form.category || 'Receipt Bill'}
          onClose={() => setViewingReceipt(false)}
        />
      )}

      {/* Dedicated Investment Plan (SIP) Picker Modal */}
      <InvestmentPlanPickerModal
        isOpen={showPlanPicker}
        onClose={() => setShowPlanPicker(false)}
        plans={investmentPlans || []}
        onSelectPlan={handleSelectPlan}
      />
    </>
  );
}