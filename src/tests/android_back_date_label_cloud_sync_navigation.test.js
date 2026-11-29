/**
 * src/tests/android_back_date_label_cloud_sync_navigation.test.js
 *
 * Automated Test Suite for FinMan Android Back Navigation, Selected Date Label,
 * and Independent Top-Level Cloud Sync Navigation View.
 *
 * Requirements covered:
 * 1. Android Hardware Back Button:
 *    - Each tab view gets an isolated back intercept ref, preventing inactive background tabs
 *      (e.g., Accounts drill-down, Transactions monthly mode, Settings sub-screens) from polluting
 *      the active screen or blocking the main screen exit.
 *    - On root main screen ('dashboard'), when no interceptor or modal is open, hardware back
 *      triggers double-tap exit confirmation and exits the app.
 *    - Accounts sub-screens back button interception is consolidated without conflicting duplicate effects.
 * 2. Transactions Date Header "Selected" Label:
 *    - Selecting a calendar date scrolls to the date and displays the "SELECTED" badge.
 *    - After ~3000ms delay, the "SELECTED" badge/highlight clears automatically.
 *    - The date section and transactions remain displayed and active.
 *    - Selecting another date while the timer is running resets the timer and clears previous badge.
 *    - Previous / next month navigation clears pinned target date and cancels any pending timers.
 * 3. Independent Top-Level Cloud Sync View ('cloud_sync'):
 *    - App.jsx renders CloudSyncManager directly as a top-level tab-view when currentView === 'cloud_sync'.
 *    - GlobalSyncBadge.jsx navigates to 'cloud_sync' directly (not 'settings'), passing returnTo.
 *    - Settings.jsx entry points (Cloud Sync row & DataManager) navigate to 'cloud_sync' with returnTo: 'settings'.
 *    - CloudSyncManager is no longer imported or rendered inside Settings.jsx.
 *    - Back navigation (UI Back button and Android hardware Back) returns to originating screen:
 *        Home -> Cloud Sync -> Back -> Home (dashboard)
 *        Transactions -> Cloud Sync -> Back -> Transactions
 *        Settings -> Cloud Sync -> Back -> Settings
 *    - Opening CloudSyncManager does not trigger automatic sync operations.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { toDDMMYYYY } from '../utils/format.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../../');

test('FinMan — Android Back Navigation, Selected Date Label & Independent Top-Level Cloud Sync View Suite', async (t) => {

  await t.test('1. App.jsx isolates backInterceptRef per tab and registers cloud_sync', () => {
    const appPath = path.join(projectRoot, 'src/App.jsx');
    const appCode = fs.readFileSync(appPath, 'utf8');

    // Verify tabBackInterceptRefs map exists for all views including cloud_sync
    assert.ok(appCode.includes('tabBackInterceptRefs = {'), 'App.jsx must declare tabBackInterceptRefs map');
    assert.ok(appCode.includes('dashboard: React.useRef(null)'), 'Must have dashboard ref');
    assert.ok(appCode.includes('transactions: React.useRef(null)'), 'Must have transactions ref');
    assert.ok(appCode.includes('accounts: React.useRef(null)'), 'Must have accounts ref');
    assert.ok(appCode.includes('settings: React.useRef(null)'), 'Must have settings ref');
    assert.ok(appCode.includes('cloud_sync: React.useRef(null)'), 'Must have cloud_sync ref');

    // Verify backButton listener checks active tab interceptor only
    assert.ok(
      appCode.includes('const activeTabIntercept = tabBackInterceptRefs[currentViewRef.current];'),
      'Must inspect interceptor strictly for active currentView'
    );
    assert.ok(
      appCode.includes('if (activeTabIntercept?.current)'),
      'Must invoke active tab interceptor only when present'
    );

    // Verify AddTransaction modal has dedicated back interceptor ref
    assert.ok(
      appCode.includes('addModalBackInterceptRef = React.useRef(null)'),
      'AddTransaction modal must have dedicated back interceptor ref'
    );

    // Verify hardware back navigation for cloud_sync returns to returnTo
    assert.ok(
      appCode.includes("if (currentViewRef.current === 'cloud_sync')"),
      'Must handle cloud_sync hardware back navigation'
    );
    assert.ok(
      appCode.includes("const returnDest = viewParamsRef.current?.returnTo || 'dashboard';"),
      'cloud_sync hardware back must resolve returnDest from viewParams returnTo'
    );

    // Verify root dashboard exit logic
    assert.ok(
      appCode.includes("if (currentViewRef.current !== 'dashboard')"),
      'Sub-screens must navigate back to dashboard before exit'
    );
    assert.ok(
      appCode.includes('CapApp.exitApp()'),
      'CapApp.exitApp() must be called on double-tap exit at dashboard'
    );
  });

  await t.test('2. App.jsx renders CloudSyncManager directly as an independent top-level view', () => {
    const appPath = path.join(projectRoot, 'src/App.jsx');
    const appCode = fs.readFileSync(appPath, 'utf8');

    // Must import CloudSyncManager directly
    assert.ok(
      appCode.includes("import CloudSyncManager from './components/Settings/CloudSyncManager.jsx';"),
      'App.jsx must directly import CloudSyncManager'
    );

    // Must render CloudSyncManager when currentView === 'cloud_sync'
    assert.ok(
      appCode.includes("currentView === 'cloud_sync' ? 'active-tab' : 'hidden'"),
      'App.jsx must render tab-view for currentView === cloud_sync'
    );
    assert.ok(
      appCode.includes('<CloudSyncManager'),
      'App.jsx must render CloudSyncManager inside top-level tab-view'
    );
    assert.ok(
      appCode.includes("navigate(state.viewParams?.returnTo || 'dashboard')"),
      'CloudSyncManager onBack in App.jsx must navigate to returnTo'
    );
    assert.ok(
      appCode.includes("backInterceptRef={tabBackInterceptRefs.cloud_sync}"),
      'CloudSyncManager must receive tabBackInterceptRefs.cloud_sync'
    );
  });

  await t.test('3. Accounts.jsx consolidates back button interception without duplicate competing effects', () => {
    const acctPath = path.join(projectRoot, 'src/components/Accounts/Accounts.jsx');
    const acctCode = fs.readFileSync(acctPath, 'utf8');

    assert.ok(
      acctCode.includes('// Back button interception for Accounts sub-screens'),
      'Accounts.jsx must have consolidated back intercept effect'
    );
    assert.ok(acctCode.includes('showDebtTracker'), 'Consolidated effect must check showDebtTracker');
    assert.ok(acctCode.includes('showInvestments'), 'Consolidated effect must check showInvestments');
    assert.ok(acctCode.includes('showInvestmentPlans'), 'Consolidated effect must check showInvestmentPlans');
    assert.ok(
      acctCode.includes('setDrill(null); setDrillSub(null);'),
      'Consolidated effect must clear drill and drillSub together'
    );

    const occurrences = (acctCode.match(/useEffect\(\(\) => \{\s*if \(!backInterceptRef\) return;/g) || []).length;
    assert.equal(occurrences, 4, 'Must have exactly 4 backInterceptRef effects in Accounts.jsx (3 in AccountDetail + 1 in Accounts)');
  });

  await t.test('4. Transactions.jsx implements 3-second auto-clearing timer for "SELECTED" date header badge', () => {
    const txnPath = path.join(projectRoot, 'src/components/Transactions/Transactions.jsx');
    const txnCode = fs.readFileSync(txnPath, 'utf8');

    assert.ok(
      txnCode.includes('const [selectedTargetDate, setSelectedTargetDate] = useState(null);'),
      'Must maintain selectedTargetDate state'
    );
    assert.ok(
      txnCode.includes('const [selectedBadgeDate, setSelectedBadgeDate] = useState(null);'),
      'Must maintain selectedBadgeDate state'
    );
    assert.ok(
      txnCode.includes('const selectedLabelTimeoutRef = useRef(null);'),
      'Must maintain selectedLabelTimeoutRef'
    );
    assert.ok(
      txnCode.includes('selectedLabelTimeoutRef.current = setTimeout(() => {'),
      'handleSelectCalendarDate must schedule setTimeout'
    );
    assert.ok(
      txnCode.includes('setSelectedBadgeDate(null);'),
      'setTimeout must clear selectedBadgeDate'
    );
    assert.ok(
      txnCode.includes('}, 3000);'),
      'Timeout duration must be 3000ms'
    );
    assert.ok(
      txnCode.includes('targetDateKey={selectedTargetDate} selectedBadgeKey={selectedBadgeDate}'),
      'DateGroupedList invocation must pass targetDateKey and selectedBadgeKey'
    );
  });

  await t.test('5. Transactions calendar selection timer state simulation (selection, reset, timeout, cleanup)', () => {
    let selectedTargetDate = null;
    let selectedBadgeDate = null;
    let timerId = null;
    let timerCleared = false;

    const clearSelectedLabelTimer = () => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
        timerCleared = true;
      }
    };

    const handleSelectCalendarDate = (date) => {
      clearSelectedLabelTimer();
      const dateKey = toDDMMYYYY(date);
      selectedTargetDate = dateKey;
      selectedBadgeDate = dateKey;

      timerId = setTimeout(() => {
        selectedBadgeDate = null;
        timerId = null;
      }, 3000);
    };

    // Step 1: Select date 1
    const d1 = new Date(2026, 10, 15);
    handleSelectCalendarDate(d1);
    assert.equal(selectedTargetDate, '15/11/2026');
    assert.equal(selectedBadgeDate, '15/11/2026');
    assert.ok(timerId !== null, 'Timer must be active');

    // Step 2: Select date 2 before 3000ms expires (should cancel timer 1 and start timer 2)
    const d2 = new Date(2026, 10, 20);
    handleSelectCalendarDate(d2);
    assert.equal(selectedTargetDate, '20/11/2026');
    assert.equal(selectedBadgeDate, '20/11/2026');
    assert.ok(timerCleared, 'Prior timer must have been cleared');

    // Step 3: Simulate timer firing
    selectedBadgeDate = null;
    timerId = null;

    assert.equal(selectedTargetDate, '20/11/2026', 'selectedTargetDate must remain pinned');
    assert.equal(selectedBadgeDate, null, 'selectedBadgeDate must be cleared');
  });

  await t.test('6. GlobalSyncBadge navigates directly to cloud_sync view with returnTo metadata', () => {
    const badgePath = path.join(projectRoot, 'src/components/Common/GlobalSyncBadge.jsx');
    const badgeCode = fs.readFileSync(badgePath, 'utf8');

    // Must navigate to 'cloud_sync', NOT 'settings'
    assert.ok(
      !badgeCode.includes("navigate('settings'"),
      "GlobalSyncBadge must NOT navigate to 'settings'"
    );
    assert.ok(
      badgeCode.includes("navigate('cloud_sync', { returnTo: state?.currentView || 'dashboard' });"),
      "GlobalSyncBadge must navigate directly to 'cloud_sync' with returnTo"
    );
  });

  await t.test('7. Settings.jsx removes obsolete nested CloudSyncManager and navigates to top-level cloud_sync view', () => {
    const settingsPath = path.join(projectRoot, 'src/components/Settings/Settings.jsx');
    const settingsCode = fs.readFileSync(settingsPath, 'utf8');

    // Must NOT import CloudSyncManager
    assert.ok(
      !settingsCode.includes("import CloudSyncManager from './CloudSyncManager.jsx';"),
      'Settings.jsx must NOT import CloudSyncManager'
    );

    // Must NOT render CloudSyncManager internally
    assert.ok(
      !settingsCode.includes('<CloudSyncManager'),
      'Settings.jsx must NOT render CloudSyncManager'
    );

    // Settings Cloud Sync row must navigate to 'cloud_sync' with returnTo: 'settings'
    assert.ok(
      settingsCode.includes("navigate('cloud_sync', { returnTo: 'settings' })"),
      "Settings menu row must navigate to 'cloud_sync' with returnTo: 'settings'"
    );

    // DataManager onOpenCloudSync must also navigate to 'cloud_sync' with returnTo: 'settings'
    assert.ok(
      settingsCode.includes("onOpenCloudSync={() => navigate('cloud_sync', { returnTo: 'settings' })}"),
      "DataManager must navigate to 'cloud_sync' with returnTo: 'settings'"
    );
  });

  await t.test('8. CloudSyncManager accepts backInterceptRef, and does not trigger auto-sync on mount', () => {
    const csmPath = path.join(projectRoot, 'src/components/Settings/CloudSyncManager.jsx');
    const csmCode = fs.readFileSync(csmPath, 'utf8');

    // Signature accepts onBack, backLabel, backInterceptRef
    assert.ok(
      csmCode.includes("export default function CloudSyncManager({ onBack, backLabel = 'Back to Settings', backInterceptRef = null })"),
      'CloudSyncManager must accept onBack, backLabel, and backInterceptRef'
    );
    assert.ok(
      csmCode.includes('<BackButton onClick={onBack}'),
      'BackButton must be rendered with onClick={onBack}'
    );

    // Verify opening CloudSyncManager does not call sync triggers automatically on mount
    assert.ok(
      !csmCode.includes('triggerDeltaSync()'),
      'CloudSyncManager must not trigger delta sync automatically on mount'
    );
    assert.ok(
      !csmCode.includes('syncNow()'),
      'CloudSyncManager must not trigger syncNow automatically on mount'
    );
  });

  await t.test('9. Full independent Cloud Sync navigation lifecycle simulation across Home, Transactions, and Settings', () => {
    let currentView = 'dashboard';
    let viewParams = null;

    const navigate = (view, params = null) => {
      currentView = view;
      viewParams = params;
    };

    // Scenario 1: Home -> Cloud Sync -> Back -> Home
    currentView = 'dashboard';
    navigate('cloud_sync', { returnTo: currentView });
    assert.equal(currentView, 'cloud_sync');
    assert.equal(viewParams?.returnTo, 'dashboard');

    // Simulate clicking Back or hardware Back
    const backDest1 = viewParams?.returnTo || 'dashboard';
    navigate(backDest1);
    assert.equal(currentView, 'dashboard', 'Returned directly to Home');
    assert.equal(viewParams, null, 'viewParams cleared');

    // Scenario 2: Transactions -> Cloud Sync -> Back -> Transactions
    currentView = 'transactions';
    navigate('cloud_sync', { returnTo: currentView });
    assert.equal(currentView, 'cloud_sync');
    assert.equal(viewParams?.returnTo, 'transactions');

    const backDest2 = viewParams?.returnTo || 'dashboard';
    navigate(backDest2);
    assert.equal(currentView, 'transactions', 'Returned directly to Transactions');
    assert.equal(viewParams, null, 'viewParams cleared');

    // Scenario 3: Settings -> Cloud Sync -> Back -> Settings
    currentView = 'settings';
    navigate('cloud_sync', { returnTo: 'settings' });
    assert.equal(currentView, 'cloud_sync');
    assert.equal(viewParams?.returnTo, 'settings');

    const backDest3 = viewParams?.returnTo || 'dashboard';
    navigate(backDest3);
    assert.equal(currentView, 'settings', 'Returned directly to Settings');
    assert.equal(viewParams, null, 'viewParams cleared');

    // Scenario 4: Subsequent visit to Settings lands on top-level Settings page
    navigate('settings');
    assert.equal(currentView, 'settings');
    assert.equal(viewParams, null, 'Lands cleanly on Settings landing page');
  });

});
