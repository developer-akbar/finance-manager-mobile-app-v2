import React, { useEffect, useState, useRef, useCallback } from 'react';
import { AppProvider, useApp } from './contexts/AppContext.jsx';
import Layout from './components/Layout/Layout.jsx';
import Dashboard from './components/Dashboard/Dashboard.jsx';
import InvestmentsPortfolio from './components/Accounts/InvestmentsPortfolio.jsx';
import Transactions from './components/Transactions/Transactions.jsx';
import Accounts from './components/Accounts/Accounts.jsx';
import Categories from './components/Categories/Categories.jsx';
import Analytics from './components/Analytics/Analytics.jsx';
import Settings from './components/Settings/Settings.jsx';
import CloudSyncManager from './components/Settings/CloudSyncManager.jsx';
import Bookmarks from './components/Bookmarks/Bookmarks.jsx';
import PinLock from './components/Common/PinLock.jsx';
import AddTransaction from './components/Transactions/AddTransaction.jsx';
import { initDB, closeDB } from './database/index.js';
import './styles/globals.css';
import './SplashScreen.css';

/**
 * Safe-area injection — runs synchronously before React paints and on orientation changes.
 * Sets data-cap-android attribute so the CSS fallback kicks in immediately,
 * then measures precise inset values across portrait and landscape.
 */
function applyAndroidSafeArea() {
  try {
    if (!window.Capacitor) return;
    if (window.Capacitor.getPlatform?.() !== 'android') return;

    // Apply CSS class immediately
    document.documentElement.setAttribute('data-cap-android', '');

    const updateInsets = () => {
      try {
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;top:env(safe-area-inset-top,0px);bottom:env(safe-area-inset-bottom,0px);left:env(safe-area-inset-left,0px);right:env(safe-area-inset-right,0px);pointer-events:none;opacity:0;';
        document.body.appendChild(probe);
        const rect = probe.getBoundingClientRect();
        document.body.removeChild(probe);

        const topPx = rect.top;
        const bottomFromEdge = window.innerHeight - rect.bottom;
        const leftPx = rect.left;
        const rightFromEdge = window.innerWidth - rect.right;

        // Detect landscape reliably across orientation API and window dimensions
        const isLandscape = window.screen?.orientation?.type
          ? window.screen.orientation.type.includes('landscape')
          : (window.innerWidth > window.innerHeight);

        if (topPx >= 0 && topPx < 120) {
          document.documentElement.style.setProperty(
            '--safe-top',
            topPx > 0 ? topPx + 'px' : (isLandscape ? '24px' : '32px')
          );
        }
        if (bottomFromEdge >= 0 && bottomFromEdge < 140) {
          document.documentElement.style.setProperty(
            '--safe-bottom',
            bottomFromEdge > 0 ? bottomFromEdge + 'px' : '16px'
          );
        }
        if (leftPx >= 0 && leftPx < 120) {
          document.documentElement.style.setProperty(
            '--safe-left',
            leftPx > 0 ? leftPx + 'px' : (isLandscape ? '24px' : '0px')
          );
        }
        if (rightFromEdge >= 0 && rightFromEdge < 120) {
          document.documentElement.style.setProperty(
            '--safe-right',
            rightFromEdge > 0 ? rightFromEdge + 'px' : (isLandscape ? '24px' : '0px')
          );
        }
      } catch { /* keep CSS fallbacks */ }
    };

    requestAnimationFrame(updateInsets);
    window.addEventListener('resize', updateInsets, { passive: true });
    window.addEventListener('orientationchange', () => {
      [50, 150, 300, 500].forEach(delay => setTimeout(updateInsets, delay));
    }, { passive: true });
  } catch { /* silent */ }
}
applyAndroidSafeArea();

// ── Back button logic ─────────────────────────────────────────────────────────
// Rule: very simple two-level model.
// Level 1  = top-level tab (dashboard / transactions / accounts / categories / settings)
// Level 2+ = child screens opened WITHIN a tab (e.g. Account Detail inside Accounts)
//
// Back button:
//   • If Add-modal open   → close modal
//   • If a child-screen is signalled via backInterceptRef → let the tab handle it
//   • If on any tab (not dashboard) → go to dashboard
//   • If on dashboard → minimizeApp (close)
//
// Child screens (AccountDetail, CategoryDetail, Settings sub-screens, etc.) each
// receive an `onBack` prop.  They do NOT call navigate(); instead they manage their
// own local state (drill / screen).  The back button calls the ref callback when set.


// ── Splash screen ─────────────────────────────────────────────────────────────
const SplashScreen = () => (
  <div className="splash-screen">
    <div className="splash-logo-wrap">
      <img src="/icon-xhdpi.png" alt="FinMan" className="splash-logo" />
      <div className="splash-app-name">FinMan</div>
      <div className="splash-tagline">Your Personal Finance Manager</div>
    </div>
    <div className="splash-spinner"/>
  </div>
);

function AppInner() {
  const { state, navigate, processDueRepeat, load } = useApp();
  const { currentView } = state;

  // ALL hooks must be called unconditionally before any early return
  const [showAdd, setShowAdd]   = useState(false);
  const [addKey,  setAddKey]    = useState(0);
  const [bookmarkToUse, setBookmarkToUse] = useState(null);
  const [backupDue, setBackupDue] = useState(false);

  // Global viewport & orientation alignment safety
  React.useEffect(() => {
    const handleViewportChange = () => {
      window.scrollTo(0, 0);
      if (document.documentElement.scrollLeft !== 0) document.documentElement.scrollLeft = 0;
      if (document.body.scrollLeft !== 0) document.body.scrollLeft = 0;
      const root = document.getElementById('root');
      if (root && root.scrollLeft !== 0) root.scrollLeft = 0;
      const shell = document.querySelector('.app-shell');
      if (shell && shell.scrollLeft !== 0) shell.scrollLeft = 0;

      // Reset horizontal scroll on all non-table scrollable surfaces
      document.querySelectorAll('.dash-screen, .dash-scrollable-content, .txn-screen, .txn-list-body, .accounts-screen, .accounts-list, .settings-screen, .settings-root, .categories-screen, .categories-list, .layout-body, .layout-screen').forEach(el => {
        if (el && el.scrollLeft !== 0) el.scrollLeft = 0;
      });

      applyAndroidSafeArea();
    };

    window.addEventListener('resize', handleViewportChange, { passive: true });
    window.addEventListener('orientationchange', () => {
      handleViewportChange();
      [50, 150, 300, 500].forEach(delay => setTimeout(handleViewportChange, delay));
    }, { passive: true });

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', handleViewportChange, { passive: true });
    }
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('orientationchange', handleViewportChange);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', handleViewportChange);
      }
    };
  }, []);

  // Process due repeat transactions on app open
  React.useEffect(() => {
    if (!state.loading) processDueRepeat();
  }, [state.loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Check if auto backup is due on app load
  React.useEffect(() => {
    const schedule = state.settings?.backupSchedule;
    if (!schedule || schedule === 'off') return;
    const last = state.settings?.lastBackupCheck;
    if (!last) { setBackupDue(true); return; }
    const daysSince = (Date.now() - new Date(last).getTime()) / (1000*60*60*24);
    const threshold = schedule === 'daily' ? 1 : schedule === 'weekly' ? 7 : 30;
    if (daysSince >= threshold) setBackupDue(true);
  }, [state.settings?.backupSchedule, state.settings?.lastBackupCheck]);

  const [toast, setToast] = useState(null);
  const toastTimeoutRef = useRef(null);
  const showToast = useCallback((msg) => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToast(msg);
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
    }, 2000);
  }, []);

  const handleNavTap = (id) => {
    // Find the scrollable elements in the active view
    const activeEl = document.querySelector('.tab-view.active-tab');
    let wasScrolled = false;
    if (activeEl) {
      const txnList = activeEl.querySelector('.txn-list');
      if (id === 'transactions') {
        wasScrolled = true;
        window.dispatchEvent(new CustomEvent('transactions-nav-tap'));
      } else {
        const scrollables = activeEl.querySelectorAll('.sub-body, .acct-detail-body, .cat-detail-body, .dash-scrollable-content, .settings-root, .accounts-list, .categories-list, .analytics-scrollable-content, .analytics-screen, .txn-monthly-list');
        scrollables.forEach(el => {
          if (el.scrollTop > 10) {
            wasScrolled = true;
            el.scrollTo({ top: 0, behavior: 'smooth' });
          }
        });
      }
    }
    // Always reset dashboard sub-screens when Dashboard nav is tapped
    if (id === 'dashboard') {
      window.dispatchEvent(new CustomEvent('reset-dashboard-view'));
    }
    // If already at top and inside deep navigation, return to parent view
    if (!wasScrolled) {
      if (id === 'categories') {
        window.dispatchEvent(new CustomEvent('reset-categories-view'));
      }
      if (id === 'accounts') {
        window.dispatchEvent(new CustomEvent('reset-accounts-view'));
      }
      if (id === 'analytics') {
        window.dispatchEvent(new CustomEvent('reset-analytics-view'));
      }
      if (id === 'settings') {
        window.dispatchEvent(new CustomEvent('reset-settings-view'));
      }
    }
  };

  const tabBackInterceptRefs = {
    dashboard: React.useRef(null),
    transactions: React.useRef(null),
    portfolio: React.useRef(null),
    bookmarks: React.useRef(null),
    accounts: React.useRef(null),
    categories: React.useRef(null),
    analytics: React.useRef(null),
    settings: React.useRef(null),
    cloud_sync: React.useRef(null),
  };
  const addModalBackInterceptRef = React.useRef(null);
  const backInterceptRef = tabBackInterceptRefs[currentView] || tabBackInterceptRefs.dashboard;
  const lastBackPressRef = useRef(0);
  const isExitingRef = useRef(false);

  const currentViewRef = useRef(currentView);
  currentViewRef.current = currentView;

  const viewParamsRef = useRef(state.viewParams);
  viewParamsRef.current = state.viewParams;

  const showAddRef = useRef(showAdd);
  showAddRef.current = showAdd;

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  // Android hardware back button handler - registered strictly once on mount
  useEffect(() => {
    let listenerHandle = null;
    let isMounted = true;

    const setup = async () => {
      try {
        const { App: CapApp } = await import('@capacitor/app');
        if (!isMounted) return;

        listenerHandle = await CapApp.addListener('backButton', () => {
          if (isExitingRef.current) return;

          // 1. If AddTransaction modal has active interceptor or is open, dismiss it
          if (addModalBackInterceptRef.current) {
            addModalBackInterceptRef.current();
            return;
          }
          if (showAddRef.current) {
            setShowAdd(false);
            return;
          }

          // 2. If the active screen registered a back-intercept callback, execute it and stop
          const activeTabIntercept = tabBackInterceptRefs[currentViewRef.current];
          if (activeTabIntercept?.current) {
            activeTabIntercept.current();
            return;
          }

          // 3. Fallback: check for any active/visible modal/overlay/popover in DOM
          const activeOverlays = Array.from(document.querySelectorAll(
            '.overlay, .bottom-sheet, .modal-backdrop, .modal-overlay, .dialog-overlay, .fullscreen-modal, .fullscreen-overlay, .sync-modal-overlay, .plans-modal-overlay, .cc-waiver-modal-overlay, .portfolio-modal-overlay, .cal-popover-backdrop'
          )).filter(el => el.offsetParent !== null || window.getComputedStyle(el).display !== 'none');
          if (activeOverlays.length > 0) {
            const topmost = activeOverlays[activeOverlays.length - 1];
            const escEvent = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
            topmost.dispatchEvent(escEvent);
            if (topmost.classList.contains('cal-popover-backdrop') || topmost.classList.contains('modal-backdrop')) {
              topmost.click();
            }
            return;
          }

          // 4. If in Cloud Sync top-level view, return to originating screen
          if (currentViewRef.current === 'cloud_sync') {
            const returnDest = viewParamsRef.current?.returnTo || 'dashboard';
            navigateRef.current?.(returnDest);
            return;
          }

          // 5. If on an inner view, return to dashboard root
          if (currentViewRef.current !== 'dashboard') {
            navigateRef.current?.('dashboard');
            return;
          }
          // 4. On dashboard root: double-tap within 2s to exit
          const now = Date.now();
          if (now - lastBackPressRef.current < 2000) {
            isExitingRef.current = true;
            CapApp.exitApp();
          } else {
            lastBackPressRef.current = now;
            showToastRef.current?.('Press BACK again to exit');
          }
        });
      } catch { /* web */ }
    };

    setup();

    return () => {
      isMounted = false;
      if (listenerHandle && typeof listenerHandle.remove === 'function') {
        listenerHandle.remove();
      }
    };
  }, []);

  // Fail-closed DB state: Never show empty dashboard if DB failed to load
  if (state.dbError) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        minHeight: '100vh', padding: '24px', background: 'var(--bg-primary, #0a0f1e)', color: 'var(--text-primary, #fff)',
        textAlign: 'center', fontFamily: 'var(--font, sans-serif)'
      }}>
        <div style={{ fontSize: '3rem', marginBottom: '16px' }}>⚠️</div>
        <div style={{ fontSize: '1.2rem', fontWeight: 800, marginBottom: '8px', color: 'var(--expense, #ff4d6a)' }}>
          Database Unavailable
        </div>
        <div style={{ fontSize: '0.82rem', color: 'var(--text-muted, #8b9bb4)', maxWidth: '360px', marginBottom: '24px', lineHeight: 1.5 }}>
          {state.dbError}
        </div>
        <button
          onClick={() => { closeDB(); load(); }}
          style={{
            padding: '12px 24px', borderRadius: '12px', background: 'var(--accent, #00e5a0)',
            color: '#000', fontWeight: 700, fontSize: '0.9rem', border: 'none', cursor: 'pointer'
          }}
        >
          Retry Connection
        </button>
      </div>
    );
  }

  // Safe to return early here — all hooks have already been called above
  if (state.loading) return <SplashScreen />;

  return (
    <PinLock>
      <Layout onNavTap={handleNavTap}>
        <div className={`tab-view ${currentView === 'dashboard' ? 'active-tab' : 'hidden'}`}>
          <Dashboard onAddTransaction={() => { setShowAdd(true); setAddKey(k => k + 1); }} backInterceptRef={tabBackInterceptRefs.dashboard}/>
        </div>
        <div className={`tab-view ${currentView === 'transactions' ? 'active-tab' : 'hidden'}`}>
          <Transactions isActive={currentView === 'transactions'} onAddTransaction={() => { setShowAdd(true); setAddKey(k => k + 1); }} backInterceptRef={tabBackInterceptRefs.transactions} viewParams={state.viewParams}/>
        </div>
        <div className={`tab-view ${currentView === 'portfolio' ? 'active-tab' : 'hidden'}`}>
          <InvestmentsPortfolio onBack={() => navigate('dashboard')} backInterceptRef={tabBackInterceptRefs.portfolio}/>
        </div>
        <div className={`tab-view ${currentView === 'bookmarks' ? 'active-tab' : 'hidden'}`}>
          <Bookmarks
            isActive={currentView === 'bookmarks'}
            onUseBookmark={(bookmark) => {
              setBookmarkToUse(bookmark);
              setShowAdd(true);
              setAddKey(k => k + 1);
            }}
            backInterceptRef={tabBackInterceptRefs.bookmarks}
          />
        </div>
        <div className={`tab-view ${currentView === 'accounts' ? 'active-tab' : 'hidden'}`}>
          <Accounts backInterceptRef={tabBackInterceptRefs.accounts}/>
        </div>
        <div className={`tab-view ${currentView === 'categories' ? 'active-tab' : 'hidden'}`}>
          <Categories backInterceptRef={tabBackInterceptRefs.categories} viewParams={state.viewParams}/>
        </div>
        <div className={`tab-view ${currentView === 'analytics' ? 'active-tab' : 'hidden'}`}>
          <Analytics backInterceptRef={tabBackInterceptRefs.analytics}/>
        </div>
        <div className={`tab-view ${currentView === 'settings' ? 'active-tab' : 'hidden'}`}>
          <Settings backInterceptRef={tabBackInterceptRefs.settings} viewParams={state.viewParams}/>
        </div>
        <div className={`tab-view ${currentView === 'cloud_sync' ? 'active-tab' : 'hidden'}`}>
          <CloudSyncManager
            onBack={() => navigate(state.viewParams?.returnTo || 'dashboard')}
            backLabel={
              state.viewParams?.returnTo === 'transactions'
                ? 'Back to Transactions'
                : state.viewParams?.returnTo === 'settings'
                ? 'Back to Settings'
                : 'Back to Home'
            }
            backInterceptRef={tabBackInterceptRefs.cloud_sync}
          />
        </div>
      </Layout>
      {showAdd && (
        <AddTransaction
          key={addKey}
          bookmarkTransaction={bookmarkToUse}
          onClose={() => {
            setShowAdd(false);
            setBookmarkToUse(null);
          }}
          onSaveAndContinue={() => {}}
          backInterceptRef={addModalBackInterceptRef}
        />
      )}
      {backupDue && (
        <div style={{position:'fixed',bottom:'calc(64px + var(--safe-bottom, 0px) + 8px)',left:12,right:12,background:'var(--bg-card)',border:'1px solid rgba(0,229,160,0.35)',borderRadius:12,padding:'10px 14px',display:'flex',alignItems:'center',gap:10,zIndex:9998,boxShadow:'0 4px 20px rgba(0,0,0,0.4)'}}>
          <span style={{fontSize:'1.2rem'}}>☁️</span>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:'0.78rem',fontWeight:700,color:'var(--text-primary)'}}>Backup Due</div>
            <div style={{fontSize:'0.65rem',color:'var(--text-muted)'}}>Go to Settings → Data to back up now</div>
          </div>
          <button onClick={() => { navigate('settings'); setBackupDue(false); }} style={{background:'var(--accent)',border:'none',borderRadius:8,color:'var(--text-primary)',fontSize:'0.68rem',fontWeight:700,padding:'5px 10px',cursor:'pointer',flexShrink:0}}>Back up</button>
          <button onClick={() => setBackupDue(false)} style={{background:'none',border:'none',color:'var(--text-muted)',fontSize:'1rem',cursor:'pointer',padding:'0 2px',flexShrink:0}}>✕</button>
        </div>
      )}
      {toast && (
        <div style={{
          position: 'fixed',
          bottom: '100px',
          left: '50%',
          transform: 'translateX(-50%)',
          background: 'rgba(20, 25, 40, 0.95)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          color: '#fff',
          padding: '10px 18px',
          borderRadius: '20px',
          fontSize: '0.78rem',
          fontWeight: 600,
          boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
          zIndex: 99999,
          pointerEvents: 'none',
          letterSpacing: '0.3px'
        }}>
          {toast}
        </div>
      )}
    </PinLock>
  );
}

export default function App() {
  const [dbState, setDbState] = React.useState({ ready: false, error: null });

  const init = useCallback(async () => {
    setDbState({ ready: false, error: null });
    try {
      await initDB();
      setDbState({ ready: true, error: null });
    } catch (err) {
      console.error('[App] Database initialization failed:', err);
      setDbState({ ready: false, error: err.message || 'Database initialization failed.' });
    }
  }, []);

  useEffect(() => {
    init();
  }, [init]);

  if (dbState.error) {
    return (
      <div style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        minHeight: '100vh', padding: '24px', background: 'var(--bg-primary, #0a0f1e)', color: 'var(--text-primary, #fff)',
        textAlign: 'center', fontFamily: 'var(--font, sans-serif)'
      }}>
        <div style={{ fontSize: '3rem', marginBottom: '16px' }}>⚠️</div>
        <div style={{ fontSize: '1.2rem', fontWeight: 800, marginBottom: '8px', color: 'var(--expense, #ff4d6a)' }}>
          Database Unavailable
        </div>
        <div style={{ fontSize: '0.82rem', color: 'var(--text-muted, #8b9bb4)', maxWidth: '360px', marginBottom: '24px', lineHeight: 1.5 }}>
          {dbState.error}
        </div>
        <button
          onClick={() => { closeDB(); init(); }}
          style={{
            padding: '12px 24px', borderRadius: '12px', background: 'var(--accent, #00e5a0)',
            color: '#000', fontWeight: 700, fontSize: '0.9rem', border: 'none', cursor: 'pointer'
          }}
        >
          Retry Database Connection
        </button>
      </div>
    );
  }

  if (!dbState.ready) return <SplashScreen />;
  return <AppProvider><AppInner/></AppProvider>;
}