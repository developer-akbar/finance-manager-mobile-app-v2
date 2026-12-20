/**
 * three_peer_sequence_gap_baseline_recovery.test.js
 *
 * Regression tests for FinMan three-peer sequence gap & authoritative baseline recovery:
 * 1. Orphan durable package recovery: peer manifest omits pkg 239..318, but Drive holds it;
 *    pullPeerDeltas discovers, verifies, decrypts, and stages it contiguously before 319..320.
 * 2. Manifest persistence & baseline transition: writeOwnDeviceManifest merges prior same-baseline
 *    packages, and ensureOwnDeviceManifestSynced prunes stale pre-baseline packages on snapshot upgrade.
 * 3. Unrecoverable sequence gaps (159..160 on dev_40e186ea92bb, 239..318 on dev_d18c4feeb533):
 *    - Before authoritative snapshot: both web peers fail closed with BLOCKED_SEQUENCE_GAP.
 *    - Android (dev_c7e4544221f4) publishes authoritative Snapshot v19 capturing all peer watermarks
 *      without altering Android's own records or investment metadata.
 *    - Localhost and Vercel auto-reconcile to Snapshot v19, align peer watermarks & local sequence
 *      cursors, preserve investment metadata, and recover idempotently.
 *    - All 3 peers subsequently exchange new incremental changes bidirectionally without gaps or duplicates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import { initDB, closeDB, getDB } from '../database/db.js';
import { setSetting } from '../database/settings.js';
import { getTransactions, addTransaction } from '../database/transactions.js';
import { computeCanonicalSha256 } from '../utils/canonicalEntity.js';
import { SNAPSHOT_FILENAME } from '../services/cloudSyncEngine.js';
import {
  executeFullSyncPass,
  publishAuthoritativeDeviceSnapshot,
  configureDeltaSyncEngine,
  clearSyncDiagnostics,
  SYNC_STATUS
} from '../services/deltaSyncCoordinator.js';
import {
  downloadAndStagePeerPackages,
  encryptDeltaPackage,
  buildDeterministicPackagePayload
} from '../services/deltaTransport.js';
import { reconcileStagedEvents } from '../services/deltaReconciliation.js';
import {
  createEmptyDeviceManifest,
  writeOwnDeviceManifest,
  readOwnDeviceManifest,
  ensureOwnDeviceManifestSynced
} from '../services/deviceManifest.js';

const TEST_PIN = '123456';
const ANDROID_ID = 'dev_c7e4544221f4';
const LOCALHOST_ID = 'dev_d18c4feeb533';
const VERCEL_ID = 'dev_40e186ea92bb';
const SNAPSHOT_V18_ID = 'snap_1794130186149_c7e45442';

class MockDriveStorage {
  constructor() {
    this.files = new Map();
    this.nextId = 1;
  }

  reset() {
    this.files.clear();
    this.nextId = 1;
  }

  async findFiles({ name, trashed = false } = {}) {
    const results = [];
    for (const file of this.files.values()) {
      if (trashed !== undefined && file.trashed !== trashed) continue;
      if (name && file.name !== name) continue;
      results.push({
        id: file.id,
        name: file.name,
        appProperties: file.appProperties,
        modifiedTime: file.modifiedTime
      });
    }
    return results;
  }

  async readFile(fileId) {
    const file = this.files.get(fileId);
    if (!file) throw new Error(`File not found: ${fileId}`);
    return file.content;
  }

  async uploadFile(arg1, arg2) {
    let name, content, appProperties = {}, mimeType = 'application/json';
    if (typeof arg1 === 'string') {
      name = arg1;
      content = arg2;
    } else {
      ({ name, content, appProperties = {}, mimeType = 'application/json' } = arg1);
    }
    for (const [id, f] of this.files.entries()) {
      if (f.name === name) {
        f.content = typeof content === 'string' ? content : JSON.stringify(content);
        f.appProperties = { ...f.appProperties, ...appProperties };
        f.modifiedTime = new Date().toISOString();
        return { id, name };
      }
    }
    const id = `mock_drive_file_${this.nextId++}`;
    this.files.set(id, {
      id,
      name,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      appProperties,
      mimeType,
      trashed: false,
      modifiedTime: new Date().toISOString()
    });
    return { id, name };
  }
}

const drive = new MockDriveStorage();
const peerDatabases = new Map();

async function switchToPeerEnv(deviceId, { reset = false } = {}) {
  try { await closeDB(); } catch {}
  clearSyncDiagnostics();

  if (reset || !peerDatabases.has(deviceId)) {
    peerDatabases.set(deviceId, new IDBFactory());
  }
  globalThis.indexedDB = peerDatabases.get(deviceId);

  const storageMap = globalThis.__peerLocalStorage || (globalThis.__peerLocalStorage = new Map());
  if (reset || !storageMap.has(deviceId)) {
    storageMap.set(deviceId, { finman_sync_device_id: deviceId });
  }
  const store = storageMap.get(deviceId);
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    clear: () => {
      for (const key of Object.keys(store)) delete store[key];
      store.finman_sync_device_id = deviceId;
    }
  };

  await initDB();
  configureDeltaSyncEngine({
    driveClient: drive,
    getAccessToken: async () => 'mock-token',
    getSessionKey: async () => TEST_PIN,
    getDeviceId: async () => deviceId
  });
  return getDB();
}

async function makeEncryptedPkg(deviceId, startSeq, endSeq, baseSnapshotId, baseCloudVersion, events) {
  const payload = buildDeterministicPackagePayload({
    deviceId,
    startSequence: startSeq,
    endSequence: endSeq,
    baseSnapshotId,
    baseCloudVersion,
    events
  });
  const encrypted = await encryptDeltaPackage(payload, TEST_PIN);
  const up = await drive.uploadFile({
    name: `${payload.package_id}.pkg`,
    content: JSON.stringify(encrypted),
    appProperties: {
      package_id: payload.package_id,
      device_id: deviceId,
      start_sequence: String(startSeq),
      end_sequence: String(endSeq),
      package_checksum: encrypted.package_checksum
    }
  });
  return { payload, encrypted, driveFileId: up.id };
}

test('Three-Peer Sequence Gap & Baseline Recovery Suite', async (t) => {
  await t.test('1. Orphan durable package on Drive (239..318 omitted from manifest) is recovered contiguously', async () => {
    drive.reset();
    const db = await switchToPeerEnv(VERCEL_ID, { reset: true });

    await db.run(
      'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, lifecycle_state) VALUES (?, ?, ?, ?, ?)',
      ['device_state', VERCEL_ID, SNAPSHOT_V18_ID, 18, 'ACTIVE']
    );
    await db.run(
      'INSERT OR REPLACE INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, ?, ?, ?)',
      [LOCALHOST_ID, 238, 238, SNAPSHOT_V18_ID]
    );
    await setSetting('last_snapshot_id', SNAPSHOT_V18_ID);
    await setSetting('last_cloud_version', '18');
    await setSetting('last_snapshot_creator_id', ANDROID_ID);

    // Orphan package 239..240 uploaded to Drive but omitted from Localhost manifest
    const p239 = { id: 'txn_orphan_239', date: '22/11/2026', time: '15:09', account: 'HDFC Bank', category: 'Food', amount: '250', inr: 250 };
    const p240 = { id: 'txn_orphan_240', date: '22/11/2026', time: '15:09', account: 'HDFC Bank', category: 'Travel', amount: '500', inr: 500 };
    const p241 = { id: 'txn_241', date: '23/11/2026', time: '10:00', account: 'HDFC Bank', category: 'Bills', amount: '1200', inr: 1200 };
    const orphanEvents = [
      {
        event_id: 'ev_orphan_239',
        device_id: LOCALHOST_ID,
        sequence: 239,
        timestamp: '2026-11-22T15:09:00.000Z',
        collection: 'transactions',
        entity_id: 'txn_orphan_239',
        operation: 'INSERT',
        base_checksum: null,
        new_checksum: await computeCanonicalSha256(p239),
        payload: p239
      },
      {
        event_id: 'ev_orphan_240',
        device_id: LOCALHOST_ID,
        sequence: 240,
        timestamp: '2026-11-22T15:09:30.000Z',
        collection: 'transactions',
        entity_id: 'txn_orphan_240',
        operation: 'INSERT',
        base_checksum: null,
        new_checksum: await computeCanonicalSha256(p240),
        payload: p240
      }
    ];
    await makeEncryptedPkg(LOCALHOST_ID, 239, 240, SNAPSHOT_V18_ID, 18, orphanEvents);

    // Subsequent package 241..241 IS listed in Localhost manifest
    const nextPkg = await makeEncryptedPkg(LOCALHOST_ID, 241, 241, SNAPSHOT_V18_ID, 18, [
      {
        event_id: 'ev_241',
        device_id: LOCALHOST_ID,
        sequence: 241,
        timestamp: '2026-11-23T10:00:00.000Z',
        collection: 'transactions',
        entity_id: 'txn_241',
        operation: 'INSERT',
        base_checksum: null,
        new_checksum: await computeCanonicalSha256(p241),
        payload: p241
      }
    ]);

    const lhManifest = createEmptyDeviceManifest({
      deviceId: LOCALHOST_ID,
      baseSnapshotId: SNAPSHOT_V18_ID,
      baseCloudVersion: 18,
      lifecycleState: 'ACTIVE'
    });
    lhManifest.last_sequence = 241;
    lhManifest.packages.push({
      package_id: nextPkg.payload.package_id,
      drive_file_id: nextPkg.driveFileId,
      start_sequence: 241,
      end_sequence: 241,
      event_count: 1,
      package_checksum: nextPkg.encrypted.package_checksum,
      base_snapshot_id: SNAPSHOT_V18_ID,
      created_at: new Date().toISOString()
    });
    await drive.uploadFile({
      name: `manifest_dev_${LOCALHOST_ID}.json`,
      content: JSON.stringify(lhManifest, null, 2)
    });

    const pullRes = await downloadAndStagePeerPackages({
      localDeviceId: VERCEL_ID,
      creatorDeviceId: ANDROID_ID,
      baseSnapshotId: SNAPSHOT_V18_ID,
      driveClient: drive,
      sessionKey: TEST_PIN
    });

    assert.equal(pullRes.stagedPackagesCount, 2, 'Both orphan 239..240 and manifest 241..241 packages must be staged');
    assert.equal(pullRes.blockedSequenceGaps.length, 0, 'No sequence gaps should remain after orphan recovery');

    const reconRes = await reconcileStagedEvents();
    assert.equal(reconRes.blockedGapCount, 0);
    assert.equal(reconRes.blockedDependencyCount, 0, JSON.stringify(reconRes));
    assert.equal(reconRes.reconciledCount, 3, JSON.stringify(reconRes));
    assert.equal(reconRes.peerWatermarks[LOCALHOST_ID], 241);

    const txns = await getTransactions();
    const ids = new Set(txns.map(x => x.id));
    assert.ok(ids.has('txn_orphan_239'), 'Orphan txn 239 must be reconciled');
    assert.ok(ids.has('txn_orphan_240'), 'Orphan txn 240 must be reconciled');
    assert.ok(ids.has('txn_241'), 'Post-orphan txn 241 must be reconciled');
  });

  await t.test('2. writeOwnDeviceManifest merges same-baseline packages and ensureOwnDeviceManifestSynced prunes stale baseline packages', async () => {
    drive.reset();
    const db = await switchToPeerEnv(LOCALHOST_ID, { reset: true });
    await db.run(
      'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, last_allocated_sequence, last_uploaded_sequence, lifecycle_state) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['device_state', LOCALHOST_ID, SNAPSHOT_V18_ID, 18, 320, 320, 'ACTIVE']
    );
    await setSetting('last_snapshot_id', SNAPSHOT_V18_ID);
    await setSetting('last_cloud_version', '18');

    const m1 = createEmptyDeviceManifest({ deviceId: LOCALHOST_ID, baseSnapshotId: SNAPSHOT_V18_ID, baseCloudVersion: 18 });
    m1.packages.push({ package_id: 'pkg_1_10', start_sequence: 1, end_sequence: 10, base_snapshot_id: SNAPSHOT_V18_ID });
    await writeOwnDeviceManifest(m1, drive);

    // Simulate stale write that omitted pkg_1_10
    const m2 = createEmptyDeviceManifest({ deviceId: LOCALHOST_ID, baseSnapshotId: SNAPSHOT_V18_ID, baseCloudVersion: 18 });
    m2.packages.push({ package_id: 'pkg_11_20', start_sequence: 11, end_sequence: 20, base_snapshot_id: SNAPSHOT_V18_ID });
    await writeOwnDeviceManifest(m2, drive);

    const readBack = await readOwnDeviceManifest(LOCALHOST_ID, drive, SNAPSHOT_V18_ID, 18);
    assert.deepEqual(readBack.packages.map(p => p.package_id), ['pkg_1_10', 'pkg_11_20']);

    // Transition to Snapshot v19 and verify stale v18 packages are pruned
    const SNAP_V19 = 'snap_1796000000000_c7e45442';
    await db.run('UPDATE sync_local_state SET base_snapshot_id = ?, base_cloud_version = ? WHERE key = ?', [SNAP_V19, 19, 'device_state']);
    await setSetting('last_snapshot_id', SNAP_V19);
    await setSetting('last_cloud_version', '19');

    const synced = await ensureOwnDeviceManifestSynced({ deviceId: LOCALHOST_ID, driveClient: drive, force: true });
    assert.equal(synced.base_snapshot_id, SNAP_V19);
    assert.equal(synced.packages.length, 0, 'Pre-baseline v18 packages must be pruned on transition to v19');
  });

  await t.test('3. Three-peer unrecoverable sequence gaps recover via authoritative Android snapshot and resume bidirectional incremental sync', async () => {
    drive.reset();
    peerDatabases.clear();

    // --- Setup Android (authoritative latest data + investment metadata) ---
    const dbAnd = await switchToPeerEnv(ANDROID_ID, { reset: true });
    await dbAnd.run(
      'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, last_allocated_sequence, last_uploaded_sequence, last_acked_sequence, lifecycle_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['device_state', ANDROID_ID, SNAPSHOT_V18_ID, 18, 400, 400, 400, 'ACTIVE']
    );
    await setSetting('last_snapshot_id', SNAPSHOT_V18_ID);
    await setSetting('last_cloud_version', '18');
    await setSetting('last_snapshot_creator_id', ANDROID_ID);

    await dbAnd.run('INSERT OR REPLACE INTO accounts (id, name, acct_type, balance, acct_group) VALUES (?, ?, ?, ?, ?)', ['acc_hdfc', 'HDFC Bank', 'Bank', 50000, 'Banking']);
    await dbAnd.run('INSERT OR REPLACE INTO accounts (id, name, acct_type, balance, acct_group) VALUES (?, ?, ?, ?, ?)', ['acc_zerodha', 'Zerodha', 'Investment', 100000, 'Investments']);
    await dbAnd.run('INSERT OR REPLACE INTO categories (id, name, type) VALUES (?, ?, ?)', ['cat_inv', 'Investment', 'Transfer-Out']);
    await dbAnd.run('INSERT OR REPLACE INTO inventory (id, product_name, quantity, avg_cost, updated_at) VALUES (?, ?, ?, ?, ?)', ['inv_1', 'Coffee Beans', 2, 450, '2026-12-20T06:00:00.000Z']);

    const invTxnId = 'inv_txn_auth_001';
    const invPayload = {
      id: invTxnId,
      Date: '19/12/2026',
      Time: '11:30',
      Account: 'HDFC Bank',
      FromAccount: 'HDFC Bank',
      ToAccount: 'Zerodha',
      Category: 'Investment',
      Note: 'TATAPOWER BUY',
      INR: 11825,
      Amount: '11825',
      Currency: 'INR',
      'Income/Expense': 'Transfer-Out',
      InvestmentTransactionType: 'BUY',
      Brokerage: 'Zerodha',
      SecuritySymbol: 'TATAPOWER',
      SecurityISIN: 'INE245A01021',
      Quantity: 50,
      UnitPrice: 236.5,
      TradeValue: 11825,
      CostBasis: 11825,
      CashImpact: -11825,
      PositionQuantityChange: 50,
      RealizedPnl: 0,
      Source: 'ZERODHA_TRADEBOOK',
      created_at: '2026-12-19T06:00:00.000Z',
      updated_at: '2026-12-19T06:00:00.000Z'
    };
    await dbAnd.run(
      `INSERT OR REPLACE INTO investment_transactions (
        id, date, time, account, from_account, to_account, category, note, inr, amount, currency, type,
        created_at, updated_at, investment_transaction_type, brokerage, security_symbol, security_isin,
        quantity, unit_price, trade_value, cost_basis, cash_impact, position_qty_change, realized_pnl, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invTxnId, invPayload.Date, invPayload.Time, invPayload.Account, invPayload.FromAccount, invPayload.ToAccount,
        invPayload.Category, invPayload.Note, invPayload.INR, invPayload.Amount, invPayload.Currency, invPayload['Income/Expense'],
        invPayload.created_at, invPayload.updated_at, invPayload.InvestmentTransactionType, invPayload.Brokerage,
        invPayload.SecuritySymbol, invPayload.SecurityISIN, invPayload.Quantity, invPayload.UnitPrice,
        invPayload.TradeValue, invPayload.CostBasis, invPayload.CashImpact, invPayload.PositionQuantityChange,
        invPayload.RealizedPnl, invPayload.Source
      ]
    );

    // Seed Drive with old v18 snapshot & peer manifests that have unrecoverable gaps:
    // - Vercel (dev_40e186ea92bb): last_sequence=162, manifest has pkg 161..162 (159..160 missing from Drive)
    // - Localhost (dev_d18c4feeb533): last_sequence=320, manifest has pkg 319..320 (239..318 missing from Drive)
    const vercelPkg161 = await makeEncryptedPkg(VERCEL_ID, 161, 162, SNAPSHOT_V18_ID, 18, [
      {
        event_id: 'ev_v_161',
        device_id: VERCEL_ID,
        sequence: 161,
        timestamp: '2026-12-18T10:00:00.000Z',
        collection: 'transactions',
        entity_id: 'txn_v_161',
        operation: 'INSERT',
        base_checksum: null,
        new_checksum: 'cv161',
        payload: { id: 'txn_v_161', date: '18/12/2026', time: '10:00', account: 'HDFC Bank', category: 'Food', amount: '100', inr: 100 }
      }
    ]);
    const vercelManifest = createEmptyDeviceManifest({ deviceId: VERCEL_ID, baseSnapshotId: SNAPSHOT_V18_ID, baseCloudVersion: 18 });
    vercelManifest.last_sequence = 162;
    vercelManifest.packages.push({
      package_id: vercelPkg161.payload.package_id,
      drive_file_id: vercelPkg161.driveFileId,
      start_sequence: 161,
      end_sequence: 162,
      event_count: 1,
      package_checksum: vercelPkg161.encrypted.package_checksum,
      base_snapshot_id: SNAPSHOT_V18_ID,
      created_at: new Date().toISOString()
    });
    await drive.uploadFile({ name: `manifest_dev_${VERCEL_ID}.json`, content: JSON.stringify(vercelManifest, null, 2) });

    const lhPkg319 = await makeEncryptedPkg(LOCALHOST_ID, 319, 320, SNAPSHOT_V18_ID, 18, [
      {
        event_id: 'ev_lh_319',
        device_id: LOCALHOST_ID,
        sequence: 319,
        timestamp: '2026-12-18T11:00:00.000Z',
        collection: 'transactions',
        entity_id: 'txn_lh_319',
        operation: 'INSERT',
        base_checksum: null,
        new_checksum: 'clh319',
        payload: { id: 'txn_lh_319', date: '18/12/2026', time: '11:00', account: 'HDFC Bank', category: 'Bills', amount: '200', inr: 200 }
      }
    ]);
    const lhManifest = createEmptyDeviceManifest({ deviceId: LOCALHOST_ID, baseSnapshotId: SNAPSHOT_V18_ID, baseCloudVersion: 18 });
    lhManifest.last_sequence = 320;
    lhManifest.packages.push({
      package_id: lhPkg319.payload.package_id,
      drive_file_id: lhPkg319.driveFileId,
      start_sequence: 319,
      end_sequence: 320,
      event_count: 1,
      package_checksum: lhPkg319.encrypted.package_checksum,
      base_snapshot_id: SNAPSHOT_V18_ID,
      created_at: new Date().toISOString()
    });
    await drive.uploadFile({ name: `manifest_dev_${LOCALHOST_ID}.json`, content: JSON.stringify(lhManifest, null, 2) });

    // --- Setup Localhost (expecting 159 from Vercel, paused with BLOCKED_SEQUENCE_GAP) ---
    const dbLh = await switchToPeerEnv(LOCALHOST_ID, { reset: true });
    await dbLh.run(
      'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, last_allocated_sequence, last_uploaded_sequence, last_acked_sequence, lifecycle_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['device_state', LOCALHOST_ID, SNAPSHOT_V18_ID, 18, 320, 320, 320, 'ACTIVE']
    );
    await dbLh.run(
      'INSERT OR REPLACE INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, ?, ?, ?)',
      [VERCEL_ID, 158, 158, SNAPSHOT_V18_ID]
    );
    await setSetting('last_snapshot_id', SNAPSHOT_V18_ID);
    await setSetting('last_cloud_version', '18');
    await setSetting('last_snapshot_creator_id', ANDROID_ID);

    const lhPreRecovery = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(lhPreRecovery.status, SYNC_STATUS.BLOCKED_SEQUENCE_GAP, 'Localhost must report BLOCKED_SEQUENCE_GAP before authoritative snapshot');

    // --- Setup Vercel (expecting 239 from Localhost, paused with BLOCKED_SEQUENCE_GAP) ---
    const dbVercel = await switchToPeerEnv(VERCEL_ID, { reset: true });
    await dbVercel.run(
      'INSERT OR REPLACE INTO sync_local_state (key, device_id, base_snapshot_id, base_cloud_version, last_allocated_sequence, last_uploaded_sequence, last_acked_sequence, lifecycle_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['device_state', VERCEL_ID, SNAPSHOT_V18_ID, 18, 162, 162, 162, 'ACTIVE']
    );
    await dbVercel.run(
      'INSERT OR REPLACE INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, ?, ?, ?)',
      [LOCALHOST_ID, 238, 238, SNAPSHOT_V18_ID]
    );
    await setSetting('last_snapshot_id', SNAPSHOT_V18_ID);
    await setSetting('last_cloud_version', '18');
    await setSetting('last_snapshot_creator_id', ANDROID_ID);

    const vercelPreRecovery = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(vercelPreRecovery.status, SYNC_STATUS.BLOCKED_SEQUENCE_GAP, 'Vercel must report BLOCKED_SEQUENCE_GAP before authoritative snapshot');

    // --- Step 1: Android publishes authoritative Snapshot v19 (without overwriting Android data) ---
    await switchToPeerEnv(ANDROID_ID);
    const pubRes = await publishAuthoritativeDeviceSnapshot({
      deviceId: ANDROID_ID,
      driveClient: drive,
      accessToken: 'mock-token',
      sessionKey: TEST_PIN,
      cloudVersion: 19
    });
    assert.equal(pubRes.success, true);
    assert.equal(pubRes.cloudVersion, 19);

    const andTxnsAfterPub = await getTransactions();
    assert.equal(andTxnsAfterPub.length, 1);
    assert.equal(andTxnsAfterPub[0].SecuritySymbol, 'TATAPOWER');
    assert.equal(andTxnsAfterPub[0].SecurityISIN, 'INE245A01021');
    assert.equal(andTxnsAfterPub[0].UnitPrice, 236.5);
    assert.equal(andTxnsAfterPub[0].PositionQuantityChange, 50);

    // --- Step 2: Localhost syncs -> auto-reconciles to Snapshot v19 despite old gap 159..160 ---
    const dbLhRecovered = await switchToPeerEnv(LOCALHOST_ID);
    const lhRecovered = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(lhRecovered.status, SYNC_STATUS.SUCCESS, 'Localhost must recover via authoritative Snapshot v19');

    const lhTxns = await getTransactions();
    assert.equal(lhTxns.length, 1);
    assert.equal(lhTxns[0].id, invTxnId);
    assert.equal(lhTxns[0].InvestmentTransactionType, 'BUY');
    assert.equal(lhTxns[0].SecuritySymbol, 'TATAPOWER');
    assert.equal(lhTxns[0].SecurityISIN, 'INE245A01021');
    assert.equal(lhTxns[0].TradeValue, 11825);
    assert.equal(lhTxns[0].CostBasis, 11825);
    assert.equal(lhTxns[0].CashImpact, -11825);
    assert.equal(lhTxns[0].PositionQuantityChange, 50);
    assert.equal(lhTxns[0].RealizedPnl, 0);

    const lhPeerVercel = (await dbLhRecovered.query('SELECT * FROM sync_peer_state WHERE peer_device_id = ?', [VERCEL_ID])).values?.[0];
    assert.equal(lhPeerVercel.last_reconciled_sequence, 162, 'Localhost must align Vercel watermark to 162');

    // Idempotency check on Localhost
    const lhRepeat = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(lhRepeat.status, SYNC_STATUS.SUCCESS);
    assert.equal((await getTransactions()).length, 1, 'Repeated sync must not duplicate records');

    // --- Step 3: Vercel syncs -> auto-reconciles to Snapshot v19 despite old gap 239..318 ---
    const dbVercelRecovered = await switchToPeerEnv(VERCEL_ID);
    const vercelRecovered = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(vercelRecovered.status, SYNC_STATUS.SUCCESS, 'Vercel must recover via authoritative Snapshot v19');

    const vercelPeerLh = (await dbVercelRecovered.query('SELECT * FROM sync_peer_state WHERE peer_device_id = ?', [LOCALHOST_ID])).values?.[0];
    assert.equal(vercelPeerLh.last_reconciled_sequence, 320, 'Vercel must align Localhost watermark to 320');

    // --- Step 4: Bidirectional incremental sync across all 3 peers ---
    // Localhost adds a new transaction (seq 321) and syncs
    await switchToPeerEnv(LOCALHOST_ID);
    await addTransaction({
      id: 'txn_post_rec_lh_1',
      Date: '20/12/2026',
      Time: '12:00',
      Account: 'HDFC Bank',
      Category: 'Food',
      Note: 'Post-recovery LH',
      INR: 350,
      Amount: '350',
      'Income/Expense': 'Expense'
    });
    const lhPush = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(lhPush.status, SYNC_STATUS.SUCCESS);
    assert.equal(lhPush.outbound.eventsUploaded, 1);

    // Vercel adds a new transaction (seq 163), pushes it, and pulls Localhost (321)
    await switchToPeerEnv(VERCEL_ID);
    await addTransaction({
      id: 'txn_post_rec_vercel_1',
      Date: '20/12/2026',
      Time: '12:05',
      Account: 'HDFC Bank',
      Category: 'Travel',
      Note: 'Post-recovery Vercel',
      INR: 750,
      Amount: '750',
      'Income/Expense': 'Expense'
    });
    const vercelBidirectional = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(vercelBidirectional.status, SYNC_STATUS.SUCCESS);
    assert.equal(vercelBidirectional.outbound.eventsUploaded, 1);
    assert.ok(new Set((await getTransactions()).map(x => x.id)).has('txn_post_rec_lh_1'), 'Vercel must receive Localhost incremental txn');

    // Android adds a new transaction (seq 401), pushes it, and pulls both Localhost (321) and Vercel (163)
    await switchToPeerEnv(ANDROID_ID);
    await addTransaction({
      id: 'txn_post_rec_and_1',
      Date: '20/12/2026',
      Time: '12:10',
      Account: 'HDFC Bank',
      Category: 'Bills',
      Note: 'Post-recovery Android',
      INR: 999,
      Amount: '999',
      'Income/Expense': 'Expense'
    });
    const andSync = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(andSync.status, SYNC_STATUS.SUCCESS);
    const andIds = new Set((await getTransactions()).map(x => x.id));
    assert.equal(andIds.size, 4);
    assert.ok(andIds.has(invTxnId) && andIds.has('txn_post_rec_lh_1') && andIds.has('txn_post_rec_vercel_1') && andIds.has('txn_post_rec_and_1'));

    // Localhost & Vercel pull final converged state
    await switchToPeerEnv(LOCALHOST_ID);
    const lhFinal = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(lhFinal.status, SYNC_STATUS.SUCCESS);
    assert.equal((await getTransactions()).length, 4, 'Localhost must converge to all 4 transactions');

    await switchToPeerEnv(VERCEL_ID);
    const vercelFinal = await executeFullSyncPass('manual', { driveClient: drive, accessToken: 'mock-token', sessionKey: TEST_PIN });
    assert.equal(vercelFinal.status, SYNC_STATUS.SUCCESS);
    assert.equal((await getTransactions()).length, 4, 'Vercel must converge to all 4 transactions');
  });
});
