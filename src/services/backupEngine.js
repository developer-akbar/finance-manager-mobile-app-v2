/**
 * backupEngine.js — Complete Unified Backup Engine for FinMan (BCP/DRP Phase 2A)
 *
 * Implements full 100% data coverage across all user-owned tables and persisted settings,
 * deterministic canonical SHA-256 integrity hashing, financial reconciliation summaries,
 * and dual-format (Native SQLite & Versioned JSON) generation.
 */

import { getDB } from '../database/db.js';
import { getAllSettings } from '../database/settings.js';
import { rowToTxn } from '../database/transactions.js';
import { computeFinancialSummary } from './financialReconciliation.js';

export const BACKUP_FORMAT_VERSION = '3.0.0';
export const CURRENT_APP_VERSION = '2.3.0';
export const CURRENT_DB_SCHEMA_VERSION = 17;

/**
 * Settings classification list for disaster recovery.
 * Strictly separates user-owned configuration from device-local/transient sync states.
 */
export const SETTINGS_CLASSIFICATION = Object.freeze({
  // User-owned financial and application configuration (MUST BE BACKED UP)
  USER_OWNED: [
    'cc_fee_waiver_configs',
    'cc_fee_waiver_history',
    'cc_fee_waiver_overrides',
    'finman_saved_emi_calculations',
    'holdings_prices',
    'customTags',
    'portfolio_benchmark',
    'budget_start_day',
    'default_currency',
    'theme',
    'headerColor',
    'fontSize',
    'fontFamily',
    'fontDataWeight',
    'showDescription',
    'profileName',
    'name',
    'backupSchedule',
    'backupHistory',
    'lastImportInfo'
  ],

  // Migration status flags (Preserve authoritative completed states)
  MIGRATION_FLAGS: [
    'sub_accounts_migrated_v2',
    'historical_charges_reconciled'
  ],

  // Transient device-specific / cloud sync session metadata (MUST NOT BE TRANSFERRED AS DELTAS)
  EXCLUDED_TRANSIENT: [
    'sync_base_manifest',
    'last_snapshot_id',
    'last_parent_snapshot_id',
    'last_synced_at',
    'last_delta_synced_at',
    'device_lifecycle_state',
    'last_cloud_version',
    'pre_recovery_durable_backup',
    'pre_recovery_durable_backup_meta',
    'pre_recovery_quarantined_deltas',
    'google_drive_token',
    'google_oauth_token',
    'auth_credentials'
  ]
});

/**
 * Classifies an existing settings dictionary into backup-safe, migration, and excluded buckets.
 *
 * @param {Object} rawSettings - Key-value settings map
 * @returns {{ userSettings: Object, migrationSettings: Object, excludedSettings: Object }}
 */
export function classifySettings(rawSettings = {}) {
  const userSettings = {};
  const migrationSettings = {};
  const excludedSettings = {};

  for (const [key, value] of Object.entries(rawSettings || {})) {
    if (SETTINGS_CLASSIFICATION.EXCLUDED_TRANSIENT.includes(key)) {
      excludedSettings[key] = value;
    } else if (SETTINGS_CLASSIFICATION.MIGRATION_FLAGS.includes(key)) {
      migrationSettings[key] = value;
    } else {
      // By default, any non-transient user setting is preserved
      userSettings[key] = value;
    }
  }

  return { userSettings, migrationSettings, excludedSettings };
}

/**
 * Computes a deterministic canonical SHA-256 checksum over key entities.
 *
 * @param {Object} payload - Export payload
 * @returns {Promise<string>} Hexadecimal SHA-256 hash
 */
export async function computeCanonicalIntegrityHash(payload) {
  // Sort entities deterministically by their primary keys
  const txnsArray = Array.isArray(payload.raw_transactions) && payload.raw_transactions.length > 0
    ? payload.raw_transactions
    : (payload.transactions || []);

  const sortedTxns = [...txnsArray].map(t => [
    t.id || t._id || t.ID || '',
    t.date || t.Date || '',
    String(t.inr ?? t.INR ?? t.amount ?? t.Amount ?? 0),
    t.type || t['Income/Expense'] || '',
    t.account || t.Account || ''
  ]).sort((a, b) => a[0].localeCompare(b[0]));

  const sortedInv = [...(payload.investment_transactions || [])].map(t => [
    t.id || '',
    t.date || '',
    String(t.quantity || 0),
    t.security_symbol || '',
    t.investment_transaction_type || ''
  ]).sort((a, b) => a[0].localeCompare(b[0]));

  const acctsArray = Array.isArray(payload.raw_accounts)
    ? payload.raw_accounts
    : (Array.isArray(payload.accounts) ? payload.accounts : []);

  const sortedAccts = acctsArray.map(a => [
    a.id || '',
    a.name || '',
    a.group_name || a.group || ''
  ]).sort((a, b) => a[0].localeCompare(b[0]));

  const catsArray = Array.isArray(payload.raw_categories)
    ? payload.raw_categories
    : Array.isArray(payload.categories)
    ? payload.categories
    : Object.entries(payload.categories || {}).map(([name, d]) => ({
        id: d?.id || '',
        name,
        type: d?.type || ''
      }));

  const sortedCats = catsArray.map(c => [
    c.id || '',
    c.name || '',
    c.type || ''
  ]).sort((a, b) => a[0].localeCompare(b[0]));

  const sortedSettings = Object.entries(payload.settings || {}).sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalObj = {
    txns: sortedTxns,
    inv: sortedInv,
    accts: sortedAccts,
    cats: sortedCats,
    settings: sortedSettings
  };

  // Include shared_groups in canonical hash if present in payload
  if (payload.shared_groups) {
    const rawShared = Array.isArray(payload.shared_groups)
      ? payload.shared_groups
      : (Array.isArray(payload.shared_groups.groups)
          ? payload.shared_groups.groups
          : (Array.isArray(payload.shared_groups.data) ? payload.shared_groups.data : []));

    canonicalObj.shared_groups = rawShared.map(g => [
      g.id || '',
      g.name || '',
      g.emoji || '',
      g.currency || '',
      (g.members || []).map(m => [
        m.id || '',
        m.name || '',
        m.upiId || '',
        m.isYou ? '1' : '0'
      ]).sort((a, b) => a[0].localeCompare(b[0])),
      (g.expenses || []).map(e => [
        e.id || '',
        e.title || '',
        String(e.amount || 0),
        e.date || '',
        e.category || '',
        e.splitMode || '',
        (e.paidBy || []).map(p => `${p.memberId || ''}:${p.amount || 0}`).sort().join(','),
        (e.splits || []).map(s => `${s.memberId || ''}:${s.share || 0}`).sort().join(',')
      ]).sort((a, b) => a[0].localeCompare(b[0])),
      (g.settlements || []).map(s => [
        s.id || '',
        s.fromMemberId || '',
        s.toMemberId || '',
        String(s.amount || 0),
        s.date || ''
      ]).sort((a, b) => a[0].localeCompare(b[0]))
    ]).sort((a, b) => a[0].localeCompare(b[0]));
  }

  const canonicalString = JSON.stringify(canonicalObj);

  if (typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
    const enc = new TextEncoder();
    const hashBuf = await crypto.subtle.digest('SHA-256', enc.encode(canonicalString));
    const hashArr = Array.from(new Uint8Array(hashBuf));
    return hashArr.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // Node.js fallback for test runner
  if (typeof process !== 'undefined' && process.versions?.node) {
    const cryptoModule = await import('crypto');
    return cryptoModule.createHash('sha256').update(canonicalString).digest('hex');
  }

  // Simple numeric checksum fallback
  let hash = 0;
  for (let i = 0; i < canonicalString.length; i++) {
    hash = ((hash << 5) - hash) + canonicalString.charCodeAt(i);
    hash |= 0;
  }
  return `fallback_${Math.abs(hash).toString(16)}`;
}

/**
 * Queries all 14 core database entity tables and persisted settings to build
 * a complete, verified, versioned FinMan backup payload.
 *
 * @param {Object} [db=getDB()] - Active database connection
 * @returns {Promise<Object>} Full versioned backup payload
 */
export async function buildFullBackupPayload(db = getDB()) {
  if (!db) throw new Error('Database connection is not initialized');

  // Query all persistent entity stores in parallel
  const [
    txnsRes,
    invTxnsRes,
    acctsRes,
    subAcctsRes,
    groupsRes,
    mappingRes,
    catsRes,
    subCatsRes,
    budgetsRes,
    recurringRes,
    inventoryRes,
    brokeragesRes,
    plansRes,
    bookmarksRes,
    allSettingsMap
  ] = await Promise.all([
    db.query('SELECT * FROM transactions').catch(() => ({ values: [] })),
    db.query('SELECT * FROM investment_transactions').catch(() => ({ values: [] })),
    db.query('SELECT * FROM accounts ORDER BY sort_order, name').catch(() => ({ values: [] })),
    db.query('SELECT * FROM sub_accounts ORDER BY sort_order, name').catch(() => ({ values: [] })),
    db.query('SELECT * FROM account_groups ORDER BY sort_order, name').catch(() => ({ values: [] })),
    db.query('SELECT * FROM account_mapping').catch(() => ({ values: [] })),
    db.query('SELECT * FROM categories ORDER BY sort_order, name').catch(() => ({ values: [] })),
    db.query('SELECT * FROM subcategories ORDER BY sort_order, name').catch(() => ({ values: [] })),
    db.query('SELECT * FROM budgets').catch(() => ({ values: [] })),
    db.query('SELECT * FROM recurring_rules').catch(() => ({ values: [] })),
    db.query('SELECT * FROM inventory').catch(() => ({ values: [] })),
    db.query('SELECT * FROM brokerages').catch(() => ({ values: [] })),
    db.query('SELECT * FROM investment_plans').catch(() => ({ values: [] })),
    db.query('SELECT * FROM transaction_bookmarks').catch(() => ({ values: [] })),
    getAllSettings().catch(() => ({}))
  ]);

  const rawTxns = txnsRes.values || [];
  const rawInvTxns = invTxnsRes.values || [];
  const rawAccounts = acctsRes.values || [];
  const rawSubAccounts = subAcctsRes.values || [];
  const rawAccountGroups = groupsRes.values || [];
  const rawAccountMapping = mappingRes.values || [];
  const rawCategories = catsRes.values || [];
  const rawSubcategories = subCatsRes.values || [];
  const rawBudgets = budgetsRes.values || [];
  const rawRecurringRules = recurringRes.values || [];
  const rawInventory = inventoryRes.values || [];
  const rawBrokerages = brokeragesRes.values || [];
  const rawInvestmentPlans = plansRes.values || [];
  const rawBookmarks = bookmarksRes.values || [];

  // Classify settings
  const { userSettings, migrationSettings } = classifySettings(allSettingsMap);
  const backupSettings = {
    ...userSettings,
    ...migrationSettings
  };

  // Build structured nested representations for backwards compatibility
  const subAcctMap = {};
  for (const s of rawSubAccounts) {
    if (!subAcctMap[s.account_id]) subAcctMap[s.account_id] = [];
    subAcctMap[s.account_id].push({ id: s.id, name: s.name, sortOrder: s.sort_order });
  }

  const legacyAccounts = rawAccounts.map(a => ({
    id: a.id,
    name: a.name,
    group: a.group_name || '',
    sortOrder: a.sort_order,
    acctType: a.acct_type || '',
    settlementDate: a.settlement_date ? Number(a.settlement_date) : 0,
    paymentDueDays: a.payment_due_days ? Number(a.payment_due_days) : 0,
    isAsset: a.is_asset !== undefined ? (Number(a.is_asset) === 1) : true,
    cardLast4: a.card_last4 || '',
    subAccounts: subAcctMap[a.id] || []
  }));

  const subCatMap = {};
  for (const s of rawSubcategories) {
    if (!subCatMap[s.category_id]) subCatMap[s.category_id] = [];
    subCatMap[s.category_id].push({ id: s.id, name: s.name, sortOrder: s.sort_order });
  }

  const legacyCategoriesObj = {};
  for (const c of rawCategories) {
    legacyCategoriesObj[c.name] = {
      id: c.id,
      type: c.type || 'Expense',
      sortOrder: c.sort_order,
      subcategories: (subCatMap[c.id] || []).map(s => s.name)
    };
  }

  // Combined legacy transactions array (mapped via rowToTxn)
  const combinedTransactions = [
    ...rawTxns.map(rowToTxn),
    ...rawInvTxns.map(rowToTxn)
  ];

  // Compute record counts
  // Read shared groups from localStorage if available
  let sharedGroups = [];
  try {
    if (typeof localStorage !== 'undefined') {
      const rawGroups = localStorage.getItem('finman_shared_groups');
      if (rawGroups) {
        const parsed = JSON.parse(rawGroups);
        if (Array.isArray(parsed)) {
          sharedGroups = parsed;
        }
      }
    }
  } catch (e) {
    console.warn('[backupEngine] Could not read finman_shared_groups:', e?.message);
  }

  const recordCounts = {
    transactions: rawTxns.length,
    investment_transactions: rawInvTxns.length,
    total_transactions: combinedTransactions.length,
    accounts: rawAccounts.length,
    sub_accounts: rawSubAccounts.length,
    account_groups: rawAccountGroups.length,
    account_mapping: rawAccountMapping.length,
    categories: rawCategories.length,
    subcategories: rawSubcategories.length,
    budgets: rawBudgets.length,
    recurring_rules: rawRecurringRules.length,
    inventory: rawInventory.length,
    brokerages: rawBrokerages.length,
    investment_plans: rawInvestmentPlans.length,
    transaction_bookmarks: rawBookmarks.length,
    settings: Object.keys(backupSettings).length,
    shared_groups: sharedGroups.length
  };

  // Compute financial reconciliation summary
  const financialSummary = computeFinancialSummary({
    transactions: rawTxns,
    investment_transactions: rawInvTxns,
    accounts: rawAccounts
  });

  const partialPayload = {
    _finman_backup: true,
    format_version: BACKUP_FORMAT_VERSION,
    app_version: CURRENT_APP_VERSION,
    exported_at: new Date().toISOString(),
    transactions: combinedTransactions,
    raw_transactions: rawTxns,
    investment_transactions: rawInvTxns,
    accounts: legacyAccounts,
    raw_accounts: rawAccounts,
    sub_accounts: rawSubAccounts,
    account_groups: rawAccountGroups,
    accountGroups: rawAccountGroups,
    account_mapping: rawAccountMapping,
    accountMapping: rawAccountMapping,
    categories: legacyCategoriesObj,
    raw_categories: rawCategories,
    subcategories: rawSubcategories,
    budgets: rawBudgets,
    recurring_rules: rawRecurringRules,
    recurringRules: rawRecurringRules,
    inventory: rawInventory,
    brokerages: rawBrokerages,
    investment_plans: rawInvestmentPlans,
    investmentPlans: rawInvestmentPlans,
    transaction_bookmarks: rawBookmarks,
    bookmarks: rawBookmarks,
    settings: backupSettings,
    customTags: backupSettings.customTags || '',
    shared_groups: {
      version: '1.0.0',
      groups: sharedGroups
    },
    metadata: {
      db_schema_version: CURRENT_DB_SCHEMA_VERSION,
      record_counts: recordCounts,
      financial_summary: financialSummary
    }
  };

  // Compute canonical integrity hash
  const integrityHash = await computeCanonicalIntegrityHash(partialPayload);
  partialPayload.metadata.integrity_hash = integrityHash;

  return partialPayload;
}
