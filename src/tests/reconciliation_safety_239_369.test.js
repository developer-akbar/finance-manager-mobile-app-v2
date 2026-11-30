import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory } from 'fake-indexeddb';
import { v4 as uuid } from 'uuid';

import { initDB, closeDB, setRawIDB } from '../database/db.js';
import { computeCanonicalSha256 } from '../utils/canonicalEntity.js';
import { computePackageChecksum, stagePeerPackageAtomically } from '../services/deltaTransport.js';
import {
  reconcileStagedEvents,
  isSafelySupersededSingleUpdate,
  mergeProvenanceProtectedPayload,
  RECONCILIATION_STATUS,
  APPROVED_BASE_SNAPSHOT_ID
} from '../services/deltaReconciliation.js';

function createSqliteAdapter(sqlite) {
  sqlite.exec(`
    CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT DEFAULT 'Expense', sort_order INTEGER DEFAULT 0);
    CREATE TABLE subcategories (id TEXT PRIMARY KEY, name TEXT NOT NULL, category_id TEXT NOT NULL, sort_order INTEGER DEFAULT 0);
    CREATE TABLE recurring_rules (id TEXT PRIMARY KEY, rule_type TEXT NOT NULL, status TEXT DEFAULT 'active', txn_type TEXT DEFAULT 'Expense', account TEXT DEFAULT '', from_account TEXT DEFAULT '', to_account TEXT DEFAULT '', category TEXT DEFAULT '', subcategory TEXT DEFAULT '', base_note TEXT DEFAULT '', description TEXT DEFAULT '', currency TEXT DEFAULT 'INR', total_amount REAL DEFAULT 0, amount_per_part REAL DEFAULT 0, total_days INTEGER DEFAULT 0, total_parts INTEGER DEFAULT 0, completed_parts INTEGER DEFAULT 0, start_date TEXT DEFAULT '', next_date TEXT DEFAULT '', end_date TEXT DEFAULT '', schedule_mode TEXT DEFAULT 'on_date', frequency TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
    CREATE TABLE transactions (id TEXT PRIMARY KEY, date TEXT NOT NULL, time TEXT DEFAULT '', account TEXT DEFAULT '', from_account TEXT DEFAULT '', to_account TEXT DEFAULT '', category TEXT DEFAULT '', subcategory TEXT DEFAULT '', note TEXT DEFAULT '', description TEXT DEFAULT '', inr REAL DEFAULT 0, amount TEXT DEFAULT '0', currency TEXT DEFAULT 'INR', type TEXT DEFAULT 'Expense', created_at TEXT, updated_at TEXT, recurring_rule_id TEXT DEFAULT '', tags TEXT DEFAULT '', split_group_id TEXT DEFAULT '', receipt_image TEXT DEFAULT '', warranty_expiry TEXT DEFAULT '', serial_no TEXT DEFAULT '', sub_account TEXT DEFAULT '', from_sub_account TEXT DEFAULT '', to_sub_account TEXT DEFAULT '', investment_account TEXT, actual_amount REAL DEFAULT 0, total_charges REAL DEFAULT 0, brokerage_charges REAL DEFAULT 0, exchange_charges REAL DEFAULT 0, stt_charges REAL DEFAULT 0, sebi_charges REAL DEFAULT 0, stamp_duty_charges REAL DEFAULT 0, gst_charges REAL DEFAULT 0, dp_charges REAL DEFAULT 0, other_charges REAL DEFAULT 0, security_display_name TEXT, settlement_mode TEXT DEFAULT 'ACTUAL', created_by_device_id TEXT DEFAULT NULL, updated_by_device_id TEXT DEFAULT NULL, created_by_provenance TEXT DEFAULT NULL, updated_by_provenance TEXT DEFAULT NULL, cdsl_charges REAL DEFAULT 0);
    CREATE TABLE sync_tombstones (id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, deleted_at TEXT NOT NULL, entity_id TEXT, generation INTEGER DEFAULT 1, deleted_checksum TEXT);
    CREATE TABLE sync_staged_packages (package_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, start_sequence INTEGER NOT NULL, end_sequence INTEGER NOT NULL, event_count INTEGER NOT NULL, package_checksum TEXT NOT NULL, drive_file_id TEXT, staged_at TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_staged_events (event_id TEXT PRIMARY KEY, package_id TEXT NOT NULL, device_id TEXT NOT NULL, sequence INTEGER NOT NULL, timestamp TEXT NOT NULL, collection TEXT NOT NULL, entity_id TEXT NOT NULL, operation TEXT NOT NULL, base_checksum TEXT, new_checksum TEXT, tombstone_generation INTEGER DEFAULT 0, payload TEXT, bundle_id TEXT, bundle_index INTEGER, bundle_total INTEGER, bundle_checksum TEXT, parent_event_id TEXT, resolution_type TEXT, resolved_event_id TEXT, resolved_conflict_id TEXT, staged_at TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_peer_state (peer_device_id TEXT PRIMARY KEY, last_staged_sequence INTEGER DEFAULT 0, last_reconciled_sequence INTEGER DEFAULT 0, updated_at TEXT, base_snapshot_id TEXT);
    CREATE TABLE sync_conflicts (conflict_id TEXT PRIMARY KEY, collection TEXT NOT NULL, entity_id TEXT NOT NULL, conflict_type TEXT NOT NULL, peer_device_id TEXT NOT NULL, event_id TEXT NOT NULL, package_id TEXT, base_checksum TEXT, local_checksum TEXT, remote_checksum TEXT, local_payload TEXT, remote_payload TEXT, status TEXT NOT NULL, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
    CREATE TABLE sync_delta_queue (event_id TEXT PRIMARY KEY, device_id TEXT, sequence INTEGER, timestamp TEXT, collection TEXT, entity_id TEXT, operation TEXT, base_checksum TEXT, new_checksum TEXT, tombstone_generation INTEGER, payload TEXT, status TEXT, bundle_id TEXT, bundle_index INTEGER, bundle_total INTEGER, bundle_checksum TEXT, parent_event_id TEXT, resolution_type TEXT, resolved_event_id TEXT, resolved_conflict_id TEXT, acknowledged_at TEXT, created_at TEXT);
    CREATE TABLE sync_local_state (key TEXT PRIMARY KEY, device_id TEXT, last_allocated_sequence INTEGER DEFAULT 0, last_pushed_sequence INTEGER DEFAULT 0, updated_at TEXT, lifecycle_state TEXT, base_snapshot_id TEXT, base_cloud_version INTEGER);
    CREATE TABLE sync_process_locks (lock_key TEXT PRIMARY KEY, owner_id TEXT, expires_at INTEGER);
  `);

  const sanitize = (vals = []) => vals.map(v => (v === undefined ? null : v));

  return {
    async query(sql, vals = []) {
      const stmt = sqlite.prepare(sql);
      return { values: stmt.all(...sanitize(vals)) };
    },
    async run(sql, vals = []) {
      const s = sql.trim().toUpperCase();
      if (s === 'BEGIN IMMEDIATE' || s === 'BEGIN TRANSACTION' || s === 'COMMIT' || s === 'ROLLBACK') {
        sqlite.exec(sql);
        return { changes: { changes: 0 } };
      }
      const res = sqlite.prepare(sql).run(...sanitize(vals));
      return { changes: { changes: res.changes } };
    },
    async executeSet(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const st of statements) {
          sqlite.prepare(st.statement).run(...sanitize(st.values || []));
        }
        sqlite.exec('COMMIT');
      } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
    }
  };
}

async function setupSqliteEnv(t) {
  globalThis.indexedDB = new IDBFactory();
  closeDB();
  const db = await initDB();
  const sqlite = new DatabaseSync(':memory:');
  const adapter = createSqliteAdapter(sqlite);

  db.query = (...args) => adapter.query(...args);
  db.run = (...args) => adapter.run(...args);
  db.executeSet = (...args) => adapter.executeSet(...args);
  setRawIDB(null);

  t.after(() => {
    sqlite.close();
    closeDB();
  });

  return { db, sqlite, adapter };
}

test('Fix A ΓÇö Narrow Provenance Canonicalization (OMIT_IF_NULL_PROVENANCE_KEYS)', async (t) => {
  await t.test('A1: null created_by_provenance / updated_by_provenance hashes identically to omitted keys', async () => {
    const webObj = { id: 'tx_1', amount: '100', inr: 100, note: 'Coffee' };
    const androidObj = { ...webObj, created_by_provenance: null, updated_by_provenance: null };
    assert.equal(await computeCanonicalSha256(androidObj), await computeCanonicalSha256(webObj));
  });

  await t.test('A2: non-null provenance ("VERIFIED") does NOT hash identically to omitted', async () => {
    const omittedObj = { id: 'tx_1', amount: '100', inr: 100 };
    const verifiedObj = { ...omittedObj, created_by_provenance: 'VERIFIED' };
    assert.notEqual(await computeCanonicalSha256(verifiedObj), await computeCanonicalSha256(omittedObj));
  });

  await t.test('A3: unrelated null property (note: null) remains distinct from omitted', async () => {
    const omittedObj = { id: 'tx_1', amount: '100', inr: 100 };
    const nullNoteObj = { ...omittedObj, note: null };
    assert.notEqual(await computeCanonicalSha256(nullNoteObj), await computeCanonicalSha256(omittedObj));
  });

  await t.test('A4: nested objects & arrays preserve canonicalization behaviour', async () => {
    const a = { id: 'tx_1', meta: { b: 2, a: 1, created_by_provenance: null }, tags: ['z', { y: null, created_by_provenance: null }] };
    const b = { id: 'tx_1', meta: { a: 1, b: 2 }, tags: ['z', { y: null }] };
    assert.equal(await computeCanonicalSha256(a), await computeCanonicalSha256(b));
  });
});

test('Fix B ΓÇö Safe NOOP_SUPERSEDED Decision & Preconditions', async (t) => {
  const peerId = 'dev_d18c4feeb533';

  async function seedChainTest(sqlite, { localRow, stagedEvents }) {
    if (localRow) {
      sqlite.prepare('INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(localRow.id, localRow.date, localRow.amount, localRow.inr, localRow.note, peerId);
    }
    sqlite.prepare('INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, ?, ?, ?)')
      .run(peerId, stagedEvents[stagedEvents.length - 1].sequence, 0, APPROVED_BASE_SNAPSHOT_ID);

    const ins = sqlite.prepare(`INSERT INTO sync_staged_events
      (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, bundle_id, staged_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STAGED')`);
    for (const e of stagedEvents) {
      ins.run(e.event_id, 'pkg_1', peerId, e.sequence, '2026-11-29T00:00:00Z', e.collection || 'transactions', e.entity_id, e.operation, e.base_checksum, e.new_checksum, e.payload ? JSON.stringify(e.payload) : null, e.bundle_id || null, '2026-11-29T00:00:00Z');
    }
  }

  await t.test('B1: Valid two-step supersession (368 -> 369 style) marks 368 RECONCILED_SUPERSEDED with 0 conflicts and 0 outbound deltas', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const id = 'tx_368';
    sqlite.prepare('INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, '29/11/2026', '120', 120, 'v2', peerId);
    const finalRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
    const baseState = { ...finalRow, amount: '100', inr: 100, note: 'v0' };
    const midState = { ...finalRow, amount: '110', inr: 110, note: 'v1' };
    const finalState = { ...finalRow };
    const h0 = await computeCanonicalSha256(baseState);
    const h1 = await computeCanonicalSha256(midState);
    const h2 = await computeCanonicalSha256(finalState);

    await seedChainTest(sqlite, {
      localRow: null,
      stagedEvents: [
        { event_id: 'e1', device_id: peerId, sequence: 1, entity_id: id, operation: 'UPDATE', base_checksum: h0, new_checksum: h1, payload: midState },
        { event_id: 'e2', device_id: peerId, sequence: 2, entity_id: id, operation: 'UPDATE', base_checksum: h1, new_checksum: h2, payload: finalState }
      ]
    });

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.conflictCount, 0);
    assert.equal(res.peerWatermarks[peerId], 2);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e1'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e2'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 0);

    // B10: Idempotent rerun produces 0 extra mutations or outbound deltas
    const rerun = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(rerun.reconciledCount, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);
  });

  await t.test('B2: Valid multi-step supersession (321 -> 323 -> 324 style)', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const id = 'tx_321';
    sqlite.prepare('INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, '28/11/2026', '50', 50, 'v3', peerId);
    const finalRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
    const s0 = { ...finalRow, note: 'v0' };
    const s1 = { ...finalRow, note: 'v1' };
    const s2 = { ...finalRow, note: 'v2' };
    const s3 = { ...finalRow };
    const [h0, h1, h2, h3] = await Promise.all([s0, s1, s2, s3].map(computeCanonicalSha256));

    await seedChainTest(sqlite, {
      localRow: null,
      stagedEvents: [
        { event_id: 'e1', device_id: peerId, sequence: 1, entity_id: id, operation: 'UPDATE', base_checksum: h0, new_checksum: h1, payload: s1 },
        { event_id: 'e2', device_id: peerId, sequence: 2, entity_id: id, operation: 'UPDATE', base_checksum: h1, new_checksum: h2, payload: s2 },
        { event_id: 'e3', device_id: peerId, sequence: 3, entity_id: id, operation: 'UPDATE', base_checksum: h2, new_checksum: h3, payload: s3 }
      ]
    });

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.conflictCount, 0);
    assert.equal(res.peerWatermarks[peerId], 3);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e1'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e2'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e3'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
  });

  const negativeCases = [
    { name: 'B3: Broken checksum chain', mod: (evts) => { evts[1].base_checksum = 'deadbeef'; } },
    { name: 'B4: Terminal checksum mismatch', mod: (evts) => { evts[1].new_checksum = 'deadbeef'; } },
    { name: 'B5: Bundled candidate', mod: (evts) => { evts[0].bundle_id = 'b1'; } },
    { name: 'B6: Intervening DELETE', mod: (evts, h1) => { evts.splice(1, 0, { event_id: 'del', sequence: 2, entity_id: evts[0].entity_id, operation: 'DELETE', base_checksum: h1, new_checksum: null }); evts[2].sequence = 3; } },
    { name: 'B7: Intervening INSERT', mod: (evts, h1) => { evts.splice(1, 0, { event_id: 'ins', sequence: 2, entity_id: evts[0].entity_id, operation: 'INSERT', base_checksum: null, new_checksum: h1, payload: evts[0].payload }); evts[2].sequence = 3; } },
    { name: 'B8: Missing relevant entity-chain event', mod: (evts) => { evts.splice(1, 1); /* e1->e3 skips e2 */ } },
    { name: 'B9: No later event', mod: (evts) => { evts.length = 1; } }
  ];

  for (const nc of negativeCases) {
    await t.test(`${nc.name} falls back to CONCURRENT_EDIT`, async (t) => {
      const { db, sqlite } = await setupSqliteEnv(t);
      const id = 'tx_neg';
      const s0 = { id, date: '28/11/2026', amount: '10', inr: 10, note: 'v0', updated_by_device_id: peerId };
      const s1 = { ...s0, note: 'v1' };
      const s2 = { ...s0, note: 'v2' };
      const s3 = { ...s0, note: 'v3' };
      const [h0, h1, h2, h3] = await Promise.all([s0, s1, s2, s3].map(computeCanonicalSha256));

      const evts = [
        { event_id: 'e1', device_id: peerId, collection: 'transactions', sequence: 1, entity_id: id, operation: 'UPDATE', base_checksum: h0, new_checksum: h1, payload: s1 },
        { event_id: 'e2', device_id: peerId, collection: 'transactions', sequence: 2, entity_id: id, operation: 'UPDATE', base_checksum: h1, new_checksum: h2, payload: s2 },
        { event_id: 'e3', device_id: peerId, collection: 'transactions', sequence: 3, entity_id: id, operation: 'UPDATE', base_checksum: h2, new_checksum: h3, payload: s3 }
      ];
      nc.mod(evts, h1);

      await seedChainTest(sqlite, { localRow: s3, stagedEvents: evts });
      const localRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
      const localHash = await computeCanonicalSha256(localRow);
      assert.equal(await isSafelySupersededSingleUpdate(db, evts[0], localRow, localHash), false);
    });
  }
});

test('Fix C ΓÇö Atomic SQLite Bundle Reconciliation & Failure Injection', async (t) => {
  const peerId = 'dev_d18c4feeb533';

  async function setupBundleScenario(t, { useExecuteSet = true } = {}) {
    const env = await setupSqliteEnv(t);
    const { db, sqlite } = env;
    if (!useExecuteSet) {
      delete db.executeSet;
    }

    const baseTx = {
      id: '2d2cff99-78b5-4377-815a-bd02ca10e8b5',
      date: '01/12/2026', time: '09:00', account: 'Amazon', category: 'Others', subcategory: 'Default',
      amount: '165', inr: 165, note: 'Nutrition', type: 'Expense', created_by_device_id: 'dev_c7e4544221f4', updated_by_device_id: peerId
    };
    sqlite.prepare('INSERT INTO transactions (id, date, time, account, category, subcategory, amount, inr, note, type, created_by_device_id, updated_by_device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(baseTx.id, baseTx.date, baseTx.time, baseTx.account, baseTx.category, baseTx.subcategory, baseTx.amount, baseTx.inr, baseTx.note, baseTx.type, baseTx.created_by_device_id, baseTx.updated_by_device_id);
    const rowInDb = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(baseTx.id);
    const hBase = await computeCanonicalSha256(rowInDb);

    const rule = { id: '8ec0dcf8-ac99-4ba8-aa08-e8b6ee79e487', rule_type: 'instalment', total_amount: 165, amount_per_part: 82, total_parts: 2, start_date: '2026-12-01' };
    const updTx = { ...baseTx, amount: '82', inr: 82, note: 'Nutrition (1/2)', recurring_rule_id: rule.id };
    const insTx = { ...baseTx, id: 'ed6fe99c-1b28-420d-94c3-a8aca218c702', date: '01/01/2027', amount: '83', inr: 83, note: 'Nutrition (2/2)', recurring_rule_id: rule.id };

    const [hRule, hUpd, hIns] = await Promise.all([rule, updTx, insTx].map(computeCanonicalSha256));
    const bundleId = baseTx.id;
    const events = [
      { event_id: 'e344', sequence: 1, collection: 'recurring_rules', entity_id: rule.id, operation: 'INSERT', base_checksum: null, new_checksum: hRule, payload: rule, bundle_id: bundleId, bundle_index: 0, bundle_total: 3 },
      { event_id: 'e345', sequence: 2, collection: 'transactions', entity_id: baseTx.id, operation: 'UPDATE', base_checksum: hBase, new_checksum: hUpd, payload: updTx, bundle_id: bundleId, bundle_index: 1, bundle_total: 3 },
      { event_id: 'e346', sequence: 3, collection: 'transactions', entity_id: insTx.id, operation: 'INSERT', base_checksum: null, new_checksum: hIns, payload: insTx, bundle_id: bundleId, bundle_index: 2, bundle_total: 3 }
    ];

    sqlite.prepare('INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 3, 0, ?)')
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    const ins = sqlite.prepare(`INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, bundle_id, bundle_index, bundle_total, staged_at, status) VALUES (?, 'pkg_b', ?, ?, '2026-11-29T00:00:00Z', ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-11-29T00:00:00Z', 'STAGED')`);
    for (const e of events) {
      ins.run(e.event_id, peerId, e.sequence, e.collection, e.entity_id, e.operation, e.base_checksum, e.new_checksum, JSON.stringify(e.payload), e.bundle_id, e.bundle_index, e.bundle_total);
    }

    return { ...env, hBase, rule, updTx, insTx };
  }

  async function assertPreBundleStateAndRetry(db, sqlite, hBase) {
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM recurring_rules').get().c, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get().c, 1);
    const curTx = sqlite.prepare("SELECT * FROM transactions WHERE id='2d2cff99-78b5-4377-815a-bd02ca10e8b5'").get();
    assert.equal(await computeCanonicalSha256(curTx), hBase);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_tombstones').get().c, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) as c FROM sync_staged_events WHERE status='STAGED'").get().c, 3);
    assert.equal(sqlite.prepare("SELECT last_reconciled_sequence FROM sync_peer_state WHERE peer_device_id=?").get(peerId).last_reconciled_sequence, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);

    // Retry succeeds cleanly
    const retryRes = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(retryRes.peerWatermarks[peerId], 3);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM recurring_rules').get().c, 1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM transactions').get().c, 2);
  }

  for (const [label, failAtWriteIdx] of [
    ['C1: Failure before first bundle write', 0],
    ['C2: Failure after first write', 1],
    ['C3: Failure between second and third writes', 2],
  ]) {
    await t.test(label, async (t) => {
      const { db, sqlite, hBase } = await setupBundleScenario(t, { useExecuteSet: true });
      const origExecSet = db.executeSet;
      let armed = true;
      db.executeSet = async (statements) => {
        if (armed) {
          armed = false;
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            for (let i = 0; i < statements.length; i++) {
              if (i === failAtWriteIdx) throw new Error(`INJECTED_FAILURE_AT_${failAtWriteIdx}`);
              sqlite.prepare(statements[i].statement).run(...(statements[i].values || []));
            }
            sqlite.exec('COMMIT');
          } catch (err) {
            try { sqlite.exec('ROLLBACK'); } catch (_) {}
            throw err;
          }
        }
        return origExecSet(statements);
      };

      await assert.rejects(() => reconcileStagedEvents({ peerDeviceId: peerId }), /INJECTED_FAILURE/);
      await assertPreBundleStateAndRetry(db, sqlite, hBase);
    });
  }

  await t.test('C4: Failure during COMMIT (BEGIN IMMEDIATE fallback) rolls back cleanly and retries', async (t) => {
    const { db, sqlite, hBase } = await setupBundleScenario(t, { useExecuteSet: false });
    const origRun = db.run;
    let armed = true;
    db.run = async (sql, vals = []) => {
      if (armed && sql.trim().toUpperCase() === 'COMMIT') {
        armed = false;
        throw new Error('INJECTED_COMMIT_FAILURE');
      }
      return origRun(sql, vals);
    };

    await assert.rejects(() => reconcileStagedEvents({ peerDeviceId: peerId }), /INJECTED_COMMIT_FAILURE/);
    await assertPreBundleStateAndRetry(db, sqlite, hBase);
  });
});

test('Section 5 ΓÇö Provenance Protection Audit (mergeProvenanceProtectedPayload)', async () => {
  const localEntity = {
    id: 'f58e070a-0eec-4a33-a4b6-769fa83ce07b',
    amount: '342',
    created_by_device_id: 'dev_c7e4544221f4',
    created_by_provenance: 'VERIFIED',
    updated_by_device_id: 'dev_c7e4544221f4',
    updated_by_provenance: 'VERIFIED'
  };
  const remotePayload = {
    id: 'f58e070a-0eec-4a33-a4b6-769fa83ce07b',
    amount: '452',
    created_by_device_id: 'dev_c7e4544221f4',
    updated_by_device_id: 'dev_d18c4feeb533'
  };
  const merged = mergeProvenanceProtectedPayload(localEntity, remotePayload);
  assert.equal(merged.amount, '452');
  // Current policy: non-generic remote device IDs are classified as verified, so omitted provenance stays undefined
  assert.equal(merged.created_by_provenance, undefined);
  assert.equal(merged.updated_by_provenance, undefined);
});

test('Section 6 ΓÇö Production-Path Integration (stagePeerPackageAtomically + reconcileStagedEvents)', async (t) => {
  const { sqlite } = await setupSqliteEnv(t);
  const peerId = 'dev_d18c4feeb533';

  // Seed baseline at seq 238 with duplicate subcategory pair + pre-existing txns
  sqlite.prepare("INSERT INTO categories (id, name, type, sort_order) VALUES ('cat_1', 'CH Needs', 'Expense', 0)").run();
  sqlite.prepare("INSERT INTO subcategories (id, name, category_id, sort_order) VALUES ('sub_old', 'House Rent', 'cat_1', 2)").run();
  sqlite.prepare("INSERT INTO subcategories (id, name, category_id, sort_order) VALUES ('sub_dup_1', 'Kitchen Needs', 'cat_1', 0)").run();
  sqlite.prepare("INSERT INTO subcategories (id, name, category_id, sort_order) VALUES ('sub_dup_2', 'Kitchen Needs', 'cat_1', 0)").run();
  sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 238, 238, ?)")
    .run(peerId, APPROVED_BASE_SNAPSHOT_ID);

  // Pre-seed seq 324 terminal state with Android SQLite NULL provenance
  sqlite.prepare("INSERT INTO transactions (id, date, amount, inr, note, created_by_device_id, updated_by_device_id, created_by_provenance, updated_by_provenance) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)")
    .run('65e49969-1c75-4b0e-b804-25249fe9ee68', '28/11/2026', '500', 500, 'Arshad', peerId, peerId);
  const tx324Final = sqlite.prepare("SELECT * FROM transactions WHERE id = '65e49969-1c75-4b0e-b804-25249fe9ee68'").get();
  const tx324Base = { ...tx324Final, note: 'v0' };
  const tx324Mid1 = { ...tx324Final, note: 'v1' };
  const tx324Mid2 = { ...tx324Final, note: 'to arshad' };

  const subOldHash = await computeCanonicalSha256(sqlite.prepare("SELECT * FROM subcategories WHERE id='sub_old'").get());
  const subDupHash = await computeCanonicalSha256(sqlite.prepare("SELECT * FROM subcategories WHERE id='sub_dup_1'").get());
  const subNew = { id: 'sub_new', name: 'House Rent', category_id: 'cat_1', sort_order: 2 };
  const [hSubNew, h324_0, h324_1, h324_2, h324_3] = await Promise.all([subNew, tx324Base, tx324Mid1, tx324Mid2, tx324Final].map(computeCanonicalSha256));

  const pkg1Payload = {
    package_id: 'pkg_dev_d18c4feeb533_000239_000241',
    device_id: peerId,
    base_snapshot_id: APPROVED_BASE_SNAPSHOT_ID,
    base_cloud_version: 18,
    start_sequence: 239,
    end_sequence: 241,
    event_count: 3,
    events: [
      { event_id: uuid(), device_id: peerId, sequence: 239, timestamp: '2026-11-22T14:51:36.739Z', collection: 'subcategories', entity_id: 'sub_new', operation: 'INSERT', base_checksum: null, new_checksum: hSubNew, payload: subNew },
      { event_id: uuid(), device_id: peerId, sequence: 240, timestamp: '2026-11-22T14:51:36.739Z', collection: 'subcategories', entity_id: 'sub_old', operation: 'DELETE', base_checksum: subOldHash, new_checksum: null, tombstone_generation: 1 },
      { event_id: uuid(), device_id: peerId, sequence: 241, timestamp: '2026-11-22T14:51:36.739Z', collection: 'subcategories', entity_id: 'sub_dup_1', operation: 'DELETE', base_checksum: subDupHash, new_checksum: null, tombstone_generation: 1 }
    ]
  };
  const pkg1Checksum = await computePackageChecksum(pkg1Payload);

  // Tampered checksum fails closed
  await assert.rejects(() => stagePeerPackageAtomically({ packagePayload: pkg1Payload, packageChecksum: 'bad_checksum', verifyChecksum: true }), /Checksum mismatch/);

  // Sequence gap rejected (staging seq 242 before 239-241)
  const gapPkg = { ...pkg1Payload, package_id: 'pkg_gap', start_sequence: 245, end_sequence: 245, event_count: 1, events: [{ ...pkg1Payload.events[0], sequence: 245 }] };
  const gapChecksum = await computePackageChecksum(gapPkg);
  await assert.rejects(() => stagePeerPackageAtomically({ packagePayload: gapPkg, packageChecksum: gapChecksum, verifyChecksum: true }), /Sequence gap/);

  // Stage pkg1 cleanly
  const s1 = await stagePeerPackageAtomically({ packagePayload: pkg1Payload, packageChecksum: pkg1Checksum, verifyChecksum: true });
  assert.equal(s1.staged, true);

  // Duplicate package staging rejected idempotently
  const s1Dup = await stagePeerPackageAtomically({ packagePayload: pkg1Payload, packageChecksum: pkg1Checksum, verifyChecksum: true });
  assert.equal(s1Dup.staged, false);
  assert.equal(s1Dup.reason, 'ALREADY_STAGED');

  // Stage pkg2 with superseded chain (242, 243 -> 244)
  const pkg2Payload = {
    package_id: 'pkg_dev_d18c4feeb533_000242_000244',
    device_id: peerId,
    base_snapshot_id: APPROVED_BASE_SNAPSHOT_ID,
    base_cloud_version: 18,
    start_sequence: 242,
    end_sequence: 244,
    event_count: 3,
    events: [
      { event_id: 'e242', device_id: peerId, sequence: 242, timestamp: '2026-11-28T08:21:01.014Z', collection: 'transactions', entity_id: tx324Final.id, operation: 'UPDATE', base_checksum: h324_0, new_checksum: h324_1, payload: tx324Mid1 },
      { event_id: 'e243', device_id: peerId, sequence: 243, timestamp: '2026-11-28T08:21:24.387Z', collection: 'transactions', entity_id: tx324Final.id, operation: 'UPDATE', base_checksum: h324_1, new_checksum: h324_2, payload: tx324Mid2 },
      { event_id: 'e244', device_id: peerId, sequence: 244, timestamp: '2026-11-28T08:21:56.946Z', collection: 'transactions', entity_id: tx324Final.id, operation: 'UPDATE', base_checksum: h324_2, new_checksum: h324_3, payload: tx324Final }
    ]
  };
  await stagePeerPackageAtomically({ packagePayload: pkg2Payload, packageChecksum: await computePackageChecksum(pkg2Payload), verifyChecksum: true });

  const rec = await reconcileStagedEvents({ peerDeviceId: peerId });
  assert.equal(rec.conflictCount, 0);
  assert.equal(rec.peerWatermarks[peerId], 244);
  assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM subcategories').get().c, 2);
  assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e242'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
  assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e243'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
  assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e244'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
  assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);
  assert.equal(sqlite.prepare('SELECT last_reconciled_sequence FROM sync_peer_state WHERE peer_device_id = ?').get(peerId).last_reconciled_sequence, 244);
});

test('Phase 2.1 ΓÇö Already-Resolved ACCEPT_REMOTE Resolution Handling', async (t) => {
  const peerId = 'dev_d18c4feeb533';

  await t.test('P2.1-1: Already-resolved ACCEPT_REMOTE + superseded UPDATE -> RECONCILED_SUPERSEDED, 0 duplicate conflicts, 0 outbound deltas', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_res_sup';
    sqlite.prepare("INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, '29/11/2026', '120', 120, 'v2', ?)").run(txId, peerId);
    const finalRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
    const s0 = { ...finalRow, amount: '100', inr: 100, note: 'v0' };
    const s1 = { ...finalRow, amount: '110', inr: 110, note: 'v1' };
    const [h0, h1, h2] = await Promise.all([s0, s1, finalRow].map(computeCanonicalSha256));

    // Pre-existing RESOLVED conflict
    sqlite.prepare("INSERT INTO sync_conflicts (conflict_id, collection, entity_id, conflict_type, peer_device_id, event_id, status, resolution, created_at, resolved_at) VALUES ('conf_1', 'transactions', ?, 'CONCURRENT_EDIT', ?, 'orig_1', 'RESOLVED', 'ACCEPT_REMOTE', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z')")
      .run(txId, peerId);
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 2, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);

    const ins = sqlite.prepare(`INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES (?, 'pkg_p21', ?, ?, '2026-11-29T00:00:00Z', 'transactions', ?, 'UPDATE', ?, ?, ?, ?, ?, ?, '2026-11-29T00:00:00Z', 'STAGED')`);
    ins.run('e1', peerId, 1, txId, h0, h1, JSON.stringify(s1), 'ACCEPT_REMOTE', 'orig_1', 'conf_1');
    ins.run('e2', peerId, 2, txId, h1, h2, JSON.stringify(finalRow), null, null, null);

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.conflictCount, 0);
    assert.equal(res.peerWatermarks[peerId], 2);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e1'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e2'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);

    const rerun = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(rerun.reconciledCount, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 1);
  });

  await t.test('P2.1-2: Already-resolved ACCEPT_REMOTE + already-applied DELETE/tombstone -> RECONCILED_IDEMPOTENT, 0 duplicate conflicts', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_res_del';
    sqlite.prepare("INSERT INTO sync_tombstones (id, entity_type, deleted_at, generation, deleted_checksum) VALUES (?, 'transaction', '2026-11-29T07:34:07.213Z', 0, NULL)").run(txId);
    sqlite.prepare("INSERT INTO sync_conflicts (conflict_id, collection, entity_id, conflict_type, peer_device_id, event_id, status, resolution, created_at, resolved_at) VALUES ('conf_del', 'transactions', ?, 'CONCURRENT_EDIT', ?, 'orig_del', 'RESOLVED', 'ACCEPT_REMOTE', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z')")
      .run(txId, peerId);
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 1, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    sqlite.prepare("INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES ('e_del', 'pkg_del', ?, 1, '2026-11-29T00:00:00Z', 'transactions', ?, 'DELETE', 'base_h', NULL, 'ACCEPT_REMOTE', 'orig_del', 'conf_del', '2026-11-29T00:00:00Z', 'STAGED')")
      .run(peerId, txId);

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.idempotentCount, 1);
    assert.equal(res.reconciledCount, 0);
    assert.equal(res.peerWatermarks[peerId], 1);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e_del'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 1);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);
  });

  await t.test('P2.1-3: Unresolved ACCEPT_REMOTE dependency without prior RESOLVED conflict preserves existing behaviour', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_unres';
    sqlite.prepare("INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, '29/11/2026', '999', 999, 'local', ?)").run(txId, peerId);
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 1, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    const payload = { id: txId, date: '29/11/2026', amount: '111', inr: 111, note: 'remote', updated_by_device_id: peerId };
    const hRem = await computeCanonicalSha256(payload);
    sqlite.prepare("INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES ('e_unres', 'pkg_u', ?, 1, '2026-11-29T00:00:00Z', 'transactions', ?, 'UPDATE', 'stale_base', ?, ?, 'ACCEPT_REMOTE', 'orig_missing', 'conf_missing', '2026-11-29T00:00:00Z', 'STAGED')")
      .run(peerId, txId, hRem, JSON.stringify(payload));

    await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e_unres'").get().status, RECONCILIATION_STATUS.RECONFLICT || RECONCILIATION_STATUS.RECONCILED_CLEAN);
    // Unresolved dependency still persists the durable resolution record in sync_conflicts (not treated as NOOP_SUPERSEDED/NOOP_IDEMPOTENT)
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 1);
  });
});

test('Phase 2.2 ΓÇö Remote-Origin ACCEPT_REMOTE Resolutions (No Local sync_conflicts Row)', async (t) => {
  const peerId = 'dev_d18c4feeb533';

  await t.test('P2.2-1: Remote ACCEPT_REMOTE + superseded UPDATE (no local conflict row) -> RECONCILED_SUPERSEDED, 0 conflicts, 0 outbound deltas, idempotent rerun', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_rem_sup';
    sqlite.prepare("INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, '29/11/2026', '120', 120, 'v2', ?)").run(txId, peerId);
    const finalRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
    const s0 = { ...finalRow, amount: '100', inr: 100, note: 'v0' };
    const s1 = { ...finalRow, amount: '110', inr: 110, note: 'v1' };
    const [h0, h1, h2] = await Promise.all([s0, s1, finalRow].map(computeCanonicalSha256));

    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 2, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);

    const ins = sqlite.prepare(`INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES (?, 'pkg_p22', ?, ?, '2026-11-29T00:00:00Z', 'transactions', ?, 'UPDATE', ?, ?, ?, ?, ?, ?, '2026-11-29T00:00:00Z', 'STAGED')`);
    ins.run('e1', peerId, 1, txId, h0, h1, JSON.stringify(s1), 'ACCEPT_REMOTE', 'web_evt_1', 'web_conf_1');
    ins.run('e2', peerId, 2, txId, h1, h2, JSON.stringify(finalRow), null, null, null);

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.conflictCount, 0);
    assert.equal(res.peerWatermarks[peerId], 2);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e1'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e2'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);

    const rerun = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(rerun.reconciledCount, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 0);
  });

  await t.test('P2.2-2: Remote ACCEPT_REMOTE + matching tombstone DELETE (no local conflict row) -> RECONCILED_IDEMPOTENT, 0 conflicts, 0 outbound deltas', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_rem_del';
    sqlite.prepare("INSERT INTO sync_tombstones (id, entity_type, deleted_at, generation, deleted_checksum) VALUES (?, 'transaction', '2026-11-29T07:34:07.213Z', 0, 'base_del_h')").run(txId);
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 1, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    sqlite.prepare("INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES ('e_del', 'pkg_p22d', ?, 1, '2026-11-29T00:00:00Z', 'transactions', ?, 'DELETE', 'base_del_h', NULL, 'ACCEPT_REMOTE', 'web_evt_del', 'web_conf_del', '2026-11-29T00:00:00Z', 'STAGED')")
      .run(peerId, txId);

    const res = await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.equal(res.idempotentCount, 1);
    assert.equal(res.reconciledCount, 0);
    assert.equal(res.peerWatermarks[peerId], 1);
    assert.equal(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e_del'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_conflicts').get().c, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) as c FROM sync_delta_queue').get().c, 0);
  });

  await t.test('P2.2-3: Invalid metadata (missing resolved_conflict_id) does NOT mark NOOP_SUPERSEDED', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_bad_meta';
    sqlite.prepare("INSERT INTO transactions (id, date, amount, inr, note, updated_by_device_id) VALUES (?, '29/11/2026', '120', 120, 'v2', ?)").run(txId, peerId);
    const finalRow = sqlite.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
    const s0 = { ...finalRow, note: 'v0' };
    const s1 = { ...finalRow, note: 'v1' };
    const [h0, h1, h2] = await Promise.all([s0, s1, finalRow].map(computeCanonicalSha256));
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 2, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    const ins = sqlite.prepare(`INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, payload, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES (?, 'pkg_bm', ?, ?, '2026-11-29T00:00:00Z', 'transactions', ?, 'UPDATE', ?, ?, ?, ?, ?, ?, '2026-11-29T00:00:00Z', 'STAGED')`);
    ins.run('e1', peerId, 1, txId, h0, h1, JSON.stringify(s1), 'ACCEPT_REMOTE', 'web_evt_1', null);
    ins.run('e2', peerId, 2, txId, h1, h2, JSON.stringify(finalRow), null, null, null);

    await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.notEqual(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e1'").get().status, RECONCILIATION_STATUS.RECONCILED_SUPERSEDED);
  });

  await t.test('P2.2-4: Tombstone deleted_checksum mismatch does NOT mark NOOP_IDEMPOTENT', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_tomb_mismatch';
    sqlite.prepare("INSERT INTO sync_tombstones (id, entity_type, deleted_at, generation, deleted_checksum) VALUES (?, 'transaction', '2026-11-29T07:34:07.213Z', 0, 'different_hash')").run(txId);
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 1, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    sqlite.prepare("INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES ('e_tm', 'pkg_tm', ?, 1, '2026-11-29T00:00:00Z', 'transactions', ?, 'DELETE', 'expected_h', NULL, 'ACCEPT_REMOTE', 'web_evt_tm', 'web_conf_tm', '2026-11-29T00:00:00Z', 'STAGED')")
      .run(peerId, txId);

    await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.notEqual(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e_tm'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
  });

  await t.test('P2.2-5: Missing tombstone on remote ACCEPT_REMOTE DELETE does NOT mark NOOP_IDEMPOTENT', async (t) => {
    const { sqlite } = await setupSqliteEnv(t);
    const txId = 'tx_no_tomb';
    sqlite.prepare("INSERT INTO sync_peer_state (peer_device_id, last_staged_sequence, last_reconciled_sequence, base_snapshot_id) VALUES (?, 1, 0, ?)")
      .run(peerId, APPROVED_BASE_SNAPSHOT_ID);
    sqlite.prepare("INSERT INTO sync_staged_events (event_id, package_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, resolution_type, resolved_event_id, resolved_conflict_id, staged_at, status) VALUES ('e_nt', 'pkg_nt', ?, 1, '2026-11-29T00:00:00Z', 'transactions', ?, 'DELETE', 'expected_h', NULL, 'ACCEPT_REMOTE', 'web_evt_nt', 'web_conf_nt', '2026-11-29T00:00:00Z', 'STAGED')")
      .run(peerId, txId);

    await reconcileStagedEvents({ peerDeviceId: peerId });
    assert.notEqual(sqlite.prepare("SELECT status FROM sync_staged_events WHERE event_id='e_nt'").get().status, RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT);
  });
});
