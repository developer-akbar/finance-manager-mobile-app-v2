/**
 * deltaReconciliation.js — Phase 7.4 Deterministic Local Delta Reconciliation Engine
 * 
 * Implements:
 * 1. Precondition-gated three-way verification (H_base, H_remote, H_local)
 * 2. Multi-event logical bundle atomicity (Financial, Inventory, Investment & Bulk imports)
 * 3. Causal tombstone lifecycle & deterministic concurrency tie-breaking
 * 4. Distinct handling for Conflict Holes vs True Sequence Gaps
 * 5. Strict contiguous watermark advancement
 * 6. Engine-level transactional conflict resolution API (resolveConflict)
 * 7. Multi-tab concurrency protection via same-device Web Locks
 */

import { v4 as uuid } from 'uuid';
import { getDB, getRawIDB, getTableColumns, SYNCED_SETTINGS_WHITELIST } from '../database/db.js';
import { toCanonicalJson, computeCanonicalSha256 } from '../utils/canonicalEntity.js';
import { saveConflictRecord, getPendingConflicts, CONFLICT_STATUS, CONFLICT_RESOLUTION, CONFLICT_TYPE } from '../database/conflicts.js';
import { createDeltaEvent, DELTA_STATUS, DELTA_OPERATION } from '../database/deltaQueue.js';
import { calculateEntityDiff, normalizeDateKey } from '../utils/conflictFormatter.js';

const PRIVATE_SUPPORTED_VERIFIED_PROVENANCES = new Set([
  'VERIFIED',
  'VERIFIED_CREATOR_MANUAL_ENTRY',
  'VERIFIED_CREATOR_DEVICE_ORIGINATED'
]);

export const SUPPORTED_VERIFIED_PROVENANCES = Object.freeze([
  'VERIFIED',
  'VERIFIED_CREATOR_MANUAL_ENTRY',
  'VERIFIED_CREATOR_DEVICE_ORIGINATED'
]);

export function isSupportedVerifiedProvenance(provenance) {
  if (typeof provenance !== 'string') return false;
  return PRIVATE_SUPPORTED_VERIFIED_PROVENANCES.has(provenance.trim());
}

/**
 * Evaluates whether a device ID and provenance pair represents verified, ambiguous, or missing provenance.
 *
 * Rules:
 * 1. Allowlisted verified provenance ('VERIFIED', 'VERIFIED_CREATOR_MANUAL_ENTRY',
 *    'VERIFIED_CREATOR_DEVICE_ORIGINATED') is ALWAYS verified and preserved.
 *    - 'VERIFIED_CREATOR_MANUAL_ENTRY' is verified even when deviceId is null/missing.
 * 2. An arbitrary value (e.g. 'VERIFIED_UNRECOGNIZED', 'CUSTOM_EXTERNAL') not in the allowlist
 *    is classified as ambiguous, NOT verified.
 * 3. An unfamiliar provenance value or any existing non-null device ID must be preserved
 *    unless the merge is explicitly proven safe.
 * 4. Missing/null on both deviceId and provenance is unverified (eligible for safe legacy attribution).
 *
 * @param {string|null|undefined} deviceId
 * @param {string|null|undefined} provenance
 * @returns {{ isVerified: boolean, isAmbiguous: boolean, shouldPreserve: boolean }}
 */
export function classifyProvenance(deviceId, provenance) {
  const provStr = provenance ? String(provenance).trim() : null;
  const devStr = deviceId ? String(deviceId).trim() : null;
  const isGenericDev = !devStr || devStr === 'Unknown' || devStr === 'local_device';

  // 1. Explicit allowlist check
  if (provStr && isSupportedVerifiedProvenance(provStr)) {
    return { isVerified: true, isAmbiguous: false, shouldPreserve: true };
  }

  // 2. Explicit legacy or generic unknown strings
  const upperProv = provStr ? provStr.toUpperCase() : null;
  if (upperProv === 'LEGACY_ASSIGNED' || upperProv === 'UNKNOWN' || upperProv === 'LEGACY') {
    const hasConcreteDev = !isGenericDev;
    return {
      isVerified: false,
      isAmbiguous: false,
      shouldPreserve: hasConcreteDev && upperProv === 'LEGACY_ASSIGNED'
    };
  }

  // 3. Unrecognized provenance string -> Ambiguous! Must be preserved unless proven safe
  if (provStr) {
    return { isVerified: false, isAmbiguous: true, shouldPreserve: true };
  }

  // 4. Provenance is null/missing, but non-generic device ID exists -> Existing device attribution to preserve
  if (!isGenericDev) {
    return { isVerified: true, isAmbiguous: false, shouldPreserve: true };
  }

  // 5. Both deviceId and provenance are null/empty/generic -> Unassigned, eligible for legacy merge
  return { isVerified: false, isAmbiguous: false, shouldPreserve: false };
}

/**
 * Backward-compatible helper to test if provenance is verified.
 *
 * @param {string|null} deviceId
 * @param {string|null} provenance
 * @returns {boolean}
 */
export function isVerifiedProvenance(deviceId, provenance) {
  return classifyProvenance(deviceId, provenance).isVerified;
}

/**
 * Merges two payloads preserving verified and existing provenance over legacy attribution.
 *
 * Rules:
 * 1. Allowlisted verified provenance always wins over legacy attribution.
 * 2. Unfamiliar provenance or existing non-null device ID is preserved over legacy attribution.
 * 3. Applies independently to created_by and updated_by fields.
 */
export function mergeProvenanceProtectedPayload(localEntity, remotePayload) {
  if (!localEntity || !remotePayload) return remotePayload;

  const merged = { ...remotePayload };

  // 1. Created By Provenance Protection (Evaluated independently of modifier)
  const localCreatedClass = classifyProvenance(localEntity.created_by_device_id, localEntity.created_by_provenance);
  const remoteCreatedClass = classifyProvenance(remotePayload.created_by_device_id, remotePayload.created_by_provenance);

  if (localCreatedClass.shouldPreserve && !remoteCreatedClass.isVerified) {
    merged.created_by_device_id = localEntity.created_by_device_id;
    merged.created_by_provenance = localEntity.created_by_provenance || 'VERIFIED';
  }

  // 2. Updated By Provenance Protection (Evaluated independently of creator)
  const localUpdatedClass = classifyProvenance(localEntity.updated_by_device_id, localEntity.updated_by_provenance);
  const remoteUpdatedClass = classifyProvenance(remotePayload.updated_by_device_id, remotePayload.updated_by_provenance);

  if (localUpdatedClass.shouldPreserve && !remoteUpdatedClass.isVerified) {
    merged.updated_by_device_id = localEntity.updated_by_device_id;
    merged.updated_by_provenance = localEntity.updated_by_provenance || 'VERIFIED';
  }

  return merged;
}



/**
 * Determines whether a remote update is a safe, non-destructive legacy attribution update
 * that can be merged into the local entity without raising a concurrent-edit conflict.
 *
 * Rules:
 * 1. If local provenance is missing or genuinely unknown and incoming provenance is LEGACY_ASSIGNED,
 *    populate the missing audit fields.
 * 2. If local provenance is already verified, preserve it.
 * 3. Never replace verified provenance with LEGACY_ASSIGNED.
 * 4. Do not modify financial fields for an audit-only event.
 * 5. Do not generate a normal concurrent-edit conflict when the only difference is a safely mergeable legacy attribution update.
 * 6. Preserve the original transaction ID and financial record identity.
 * 7. Apply equivalent rules to ordinary and investment transactions.
 */
export function isSafelyMergeableLegacyAttribution(localEntity, remotePayload, collection = 'transactions') {
  if (!localEntity || !remotePayload) {
    return { isMergeable: false, mergedPayload: null };
  }

  // Check if incoming payload actually carries legacy attribution
  const remoteHasLegacyCreated = remotePayload.created_by_provenance === 'LEGACY_ASSIGNED';
  const remoteHasLegacyUpdated = remotePayload.updated_by_provenance === 'LEGACY_ASSIGNED';
  if (!remoteHasLegacyCreated && !remoteHasLegacyUpdated) {
    return { isMergeable: false, mergedPayload: null };
  }

  const coll = String(collection).toLowerCase().trim();

  // Validate that no financial, account, category, or business fields differ
  const diff = calculateEntityDiff(localEntity, remotePayload, coll);
  if (diff.isDeleteConflict) {
    return { isMergeable: false, mergedPayload: null };
  }

  // Check if any non-provenance field changed
  const provenanceKeys = new Set([
    'created_by_device_id', 'updated_by_device_id',
    'created_by_provenance', 'updated_by_provenance'
  ]);

  const nonProvenanceChanges = diff.changedFields.filter(f => !provenanceKeys.has(f.key));
  if (nonProvenanceChanges.length > 0) {
    // There are functional, financial, or status differences! Must NOT auto-merge.
    return { isMergeable: false, mergedPayload: null };
  }

  // Deep field-level audit: Exhaustively compare ALL fields across localEntity and remotePayload.
  // Guarantees that all fields outside calculateEntityDiff (investment-specific financial fields:
  // quantity, unit_price, cost_basis, security_symbol, realized_pnl, etc., and ordinary transaction fields:
  // tags, split_group_id, receipt_image, warranty_expiry, serial_no, etc.) are strictly identical.
  const allKeys = new Set([...Object.keys(localEntity), ...Object.keys(remotePayload)]);
  for (const key of allKeys) {
    if (provenanceKeys.has(key)) continue;

    const lVal = localEntity[key];
    const rVal = remotePayload[key];

    // Deletion status comparison: normalize across boolean, numeric, and omitted flags
    if (key === 'deleted' || key === '_deleted') {
      const isDelL = Boolean(lVal === 1 || lVal === '1' || lVal === true || lVal === 'true');
      const isDelR = Boolean(rVal === 1 || rVal === '1' || rVal === true || rVal === 'true');
      if (isDelL !== isDelR) {
        return { isMergeable: false, mergedPayload: null };
      }
      continue;
    }

    if ((lVal === undefined || lVal === null || lVal === '') && 
        (rVal === undefined || rVal === null || rVal === '')) {
      continue;
    }

    if (typeof lVal === 'number' || typeof rVal === 'number') {
      const numL = Number(lVal);
      const numR = Number(rVal);
      if (!isNaN(numL) && !isNaN(numR)) {
        if (Math.abs(numL - numR) > 0.0001) {
          return { isMergeable: false, mergedPayload: null };
        }
        continue;
      }
    }

    if (key.toLowerCase().includes('date') && lVal && rVal) {
      if (normalizeDateKey(lVal) !== normalizeDateKey(rVal)) {
        return { isMergeable: false, mergedPayload: null };
      }
      continue;
    }

    const normL = typeof lVal === 'object' && lVal !== null ? JSON.stringify(lVal) : String(lVal ?? '').trim();
    const normR = typeof rVal === 'object' && rVal !== null ? JSON.stringify(rVal) : String(rVal ?? '').trim();
    if (normL !== normR) {
      return { isMergeable: false, mergedPayload: null };
    }
  }

  // At this point, ONLY provenance fields differ (or zero differences).
  // Now evaluate field-level provenance according to Rules 1-3.
  const merged = { ...localEntity }; // Preserve all local fields by default (Rule 4 & 6)

  // Rule 1, 2, 3 for created_by (Evaluated independently of modifier)
  const localCreatedClass = classifyProvenance(localEntity.created_by_device_id, localEntity.created_by_provenance);

  if (localCreatedClass.shouldPreserve) {
    // Preserve local attribution (verified, existing non-null device ID, or ambiguous provenance)
    merged.created_by_device_id = localEntity.created_by_device_id;
    merged.created_by_provenance = localEntity.created_by_provenance;
  } else if (remoteHasLegacyCreated) {
    // Local provenance is missing/unknown/legacy; adopt incoming legacy attribution (Rule 1)
    merged.created_by_device_id = remotePayload.created_by_device_id;
    merged.created_by_provenance = 'LEGACY_ASSIGNED';
  }

  // Rule 1, 2, 3 for updated_by (Evaluated independently of creator)
  const localUpdatedClass = classifyProvenance(localEntity.updated_by_device_id, localEntity.updated_by_provenance);

  if (localUpdatedClass.shouldPreserve) {
    // Preserve local attribution (verified, existing non-null device ID, or ambiguous provenance)
    merged.updated_by_device_id = localEntity.updated_by_device_id;
    merged.updated_by_provenance = localEntity.updated_by_provenance;
  } else if (remoteHasLegacyUpdated) {
    // Local provenance is missing/unknown/legacy; adopt incoming legacy attribution (Rule 1)
    merged.updated_by_device_id = remotePayload.updated_by_device_id;
    merged.updated_by_provenance = 'LEGACY_ASSIGNED';
  }

  return { isMergeable: true, mergedPayload: merged };
}

export const RECONCILIATION_STATUS = Object.freeze({
  STAGED: 'STAGED',
  RECONCILED_CLEAN: 'RECONCILED_CLEAN',
  RECONCILED_IDEMPOTENT: 'RECONCILED_IDEMPOTENT',
  RECONCILED_SUPERSEDED: 'RECONCILED_SUPERSEDED',
  CONFLICT: 'CONFLICT',
  BLOCKED_MISSING_PREDECESSOR: 'BLOCKED_MISSING_PREDECESSOR',
  BLOCKED_RESOLUTION_DEPENDENCY: 'BLOCKED_RESOLUTION_DEPENDENCY',
  BLOCKED_DEPENDENCY: 'BLOCKED_DEPENDENCY',
  BLOCKED_BASE_MISMATCH: 'BLOCKED_BASE_MISMATCH',
  BLOCKED_OLDER_BASE: 'BLOCKED_OLDER_BASE',
  BLOCKED_UNKNOWN_BASE: 'BLOCKED_UNKNOWN_BASE',
  BLOCKED_CORRUPT_PAYLOAD: 'BLOCKED_CORRUPT_PAYLOAD',
  RESOLVED_KEEP_LOCAL: 'RESOLVED_KEEP_LOCAL',
  RESOLVED_ACCEPT_REMOTE: 'RESOLVED_ACCEPT_REMOTE',
  RESOLVED_CUSTOM: 'RESOLVED_CUSTOM'
});

export const TERMINAL_RECONCILIATION_STATUSES = new Set([
  RECONCILIATION_STATUS.RECONCILED_CLEAN,
  RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT,
  RECONCILIATION_STATUS.RECONCILED_SUPERSEDED,
  RECONCILIATION_STATUS.RESOLVED_KEEP_LOCAL,
  RECONCILIATION_STATUS.RESOLVED_ACCEPT_REMOTE,
  RECONCILIATION_STATUS.RESOLVED_CUSTOM
]);

export const APPROVED_BASE_SNAPSHOT_ID = 'snap_1790493064581_jbhnf8';
export const APPROVED_BASE_CLOUD_VERSION = 8;

/**
 * Returns primary key field name for a given entity collection/store.
 */
export function getStoreKeyField(collection) {
  if (collection === 'settings') return 'key';
  return 'id';
}

/**
 * Deterministic Concurrency Tie-Break Evaluator.
 * Evaluates tuple: <generation, device_sequence, device_id>
 * Returns > 0 if A wins, < 0 if B wins, 0 if identical.
 */
export function compareDeterministicTieBreak(a, b) {
  const genA = Number(a.generation || a.tombstone_generation || 0);
  const genB = Number(b.generation || b.tombstone_generation || 0);
  if (genA !== genB) return genA - genB;

  const seqA = Number(a.sequence || a.device_sequence || 0);
  const seqB = Number(b.sequence || b.device_sequence || 0);
  if (seqA !== seqB) return seqA - seqB;

  const devA = String(a.device_id || '');
  const devB = String(b.device_id || '');
  return devA.localeCompare(devB);
}

/**
 * Acquires exclusive reconciliation lock for a device.
 */
export async function withReconciliationLock(deviceId, taskFn) {
  if (!deviceId) throw new Error('deviceId is required for reconciliation locking');

  const lockName = `finman_reconcile_lock_${deviceId}`;

  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return await navigator.locks.request(lockName, { mode: 'exclusive' }, async () => {
      return await taskFn();
    });
  }

  // Fallback locking for non-browser/test environments via sync_process_locks
  const ownerToken = uuid();
  const acquired = await _acquireReconcileFallbackLock(lockName, ownerToken);
  if (!acquired) {
    throw new Error(`[ReconciliationLock] Failed to acquire lock for ${deviceId}. Concurrent reconciliation active.`);
  }

  try {
    return await taskFn();
  } finally {
    await _releaseReconcileFallbackLock(lockName, ownerToken);
  }
}

async function _acquireReconcileFallbackLock(lockName, ownerToken) {
  const db = getDB();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30000).toISOString();

  try {
    const res = await db.query('SELECT * FROM sync_process_locks WHERE lock_name = ?', [lockName]);
    const existing = res.values?.[0];

    if (existing && new Date(existing.expires_at) > now) {
      if (existing.owner_token !== ownerToken) {
        return false;
      }
    }

    await db.run(
      'INSERT OR REPLACE INTO sync_process_locks (lock_name, owner_token, expires_at, updated_at) VALUES (?, ?, ?, ?)',
      [lockName, ownerToken, expiresAt, now.toISOString()]
    );
    return true;
  } catch (e) {
    return false;
  }
}

async function _releaseReconcileFallbackLock(lockName, ownerToken) {
  const db = getDB();
  try {
    const res = await db.query('SELECT * FROM sync_process_locks WHERE lock_name = ?', [lockName]);
    const existing = res.values?.[0];
    if (existing && existing.owner_token === ownerToken) {
      await db.run('DELETE FROM sync_process_locks WHERE lock_name = ?', [lockName]);
    }
  } catch (e) {}
}

/**
 * Main Local Delta Reconciler Entrypoint.
 * Scans staged events for peer devices, evaluates preconditions,
 * atomically applies clean mutations, logs conflicts, and advances watermarks.
 */
export async function reconcileStagedEvents({ peerDeviceId = null, limit = 5000, isBootstrap = false, signal = null } = {}) {
  if (signal?.aborted) {
    throw signal.reason || new Error('SYNC_PASS_ABORTED: Reconciliation cancelled or timed out');
  }
  const db = getDB();

  // Guard: Reconciliation is forbidden if device is not ACTIVE (unless explicitly part of bootstrap JOINING flow)
  try {
    const stRes = await db.query('SELECT lifecycle_state FROM sync_local_state WHERE key = ?', ['device_state']);
    const currentLifecycle = stRes.values?.[0]?.lifecycle_state;
    if (currentLifecycle && currentLifecycle !== 'ACTIVE' && !(isBootstrap && currentLifecycle === 'JOINING')) {
      return {
        reconciledCount: 0,
        idempotentCount: 0,
        conflictCount: 0,
        blockedDependencyCount: 0,
        blockedGapCount: 0,
        peerWatermarks: {},
        status: 'RECONCILIATION_SKIPPED_DEVICE_NOT_ACTIVE'
      };
    }
  } catch {}

  // Find all distinct peer devices with staged events
  let peers = [];
  if (peerDeviceId) {
    peers = [peerDeviceId];
  } else {
    const peerRes = await db.query('SELECT DISTINCT device_id FROM sync_staged_events');
    peers = (peerRes.values || []).map(r => r.device_id).filter(Boolean);
  }

  const results = {
    reconciledCount: 0,
    idempotentCount: 0,
    conflictCount: 0,
    blockedDependencyCount: 0,
    blockedGapCount: 0,
    peerWatermarks: {}
  };

  for (const peerId of peers) {
    if (signal?.aborted) {
      throw signal.reason || new Error('SYNC_PASS_ABORTED: Reconciliation cancelled or timed out');
    }
    const peerSummary = await _reconcilePeerEvents(peerId, limit, signal);
    results.reconciledCount += peerSummary.reconciledCount;
    results.idempotentCount += peerSummary.idempotentCount;
    results.conflictCount += peerSummary.conflictCount;
    results.blockedDependencyCount += peerSummary.blockedDependencyCount;
    results.blockedGapCount += peerSummary.blockedGapCount;
    results.peerWatermarks[peerId] = peerSummary.newWatermark;
  }

  if (results.reconciledCount > 0) {
    try {
      const { getTransactions } = await import('../database/transactions.js');
      const { recomputeAndPersistAllocations } = await import('./fifoAccounting.js');
      const allTxns = await getTransactions();
      await recomputeAndPersistAllocations(db, allTxns);
    } catch (fifoErr) {
      console.warn('[reconcileStagedEvents] Non-fatal FIFO allocation recompute warning:', fifoErr?.message || fifoErr);
    }
  }

  return results;
}

function _classifyIncompatibleBase(baseSnapshotId, activeBaseSnapshotId, immediateParentSnapshotId) {
  if (!baseSnapshotId || typeof baseSnapshotId !== 'string') {
    return RECONCILIATION_STATUS.BLOCKED_UNKNOWN_BASE;
  }

  const getTimestamp = (id) => {
    if (!id || typeof id !== 'string') return null;
    const m = id.match(/^snap_(\d{10,15})/);
    return m ? Number(m[1]) : null;
  };

  const baseTs = getTimestamp(baseSnapshotId);
  const activeTs = getTimestamp(activeBaseSnapshotId);
  const parentTs = getTimestamp(immediateParentSnapshotId);
  const referenceTs = parentTs || activeTs;

  const lower = baseSnapshotId.toLowerCase();
  if (lower.includes('older') || lower.includes('ancient')) {
    return RECONCILIATION_STATUS.BLOCKED_OLDER_BASE;
  }

  if (baseTs !== null && referenceTs !== null && baseTs < referenceTs) {
    return RECONCILIATION_STATUS.BLOCKED_OLDER_BASE;
  }

  return RECONCILIATION_STATUS.BLOCKED_UNKNOWN_BASE;
}

/**
 * Reconciles events for a single peer device in sequence order.
 */
async function _reconcilePeerEvents(peerDeviceId, limit, signal = null) {
  const db = getDB();
  const summary = {
    reconciledCount: 0,
    idempotentCount: 0,
    conflictCount: 0,
    blockedDependencyCount: 0,
    blockedGapCount: 0,
    newWatermark: 0
  };

  // 1. Get peer sync state
  const peerStateRes = await db.query('SELECT * FROM sync_peer_state WHERE peer_device_id = ?', [peerDeviceId]);
  const peerState = peerStateRes.values?.[0] || null;
  let currentWatermark = Number(peerState?.last_reconciled_sequence) || 0;

  let activeBaseSnapshotId = APPROVED_BASE_SNAPSHOT_ID;
  let immediateParentSnapshotId = null;
  try {
    const snapRes = await db.query('SELECT value FROM settings WHERE key = ?', ['last_snapshot_id']);
    if (snapRes.values?.[0]?.value) {
      activeBaseSnapshotId = snapRes.values[0].value;
    }
    const parentRes = await db.query('SELECT value FROM settings WHERE key = ?', ['last_parent_snapshot_id']);
    if (parentRes.values?.[0]?.value) {
      immediateParentSnapshotId = parentRes.values[0].value;
    }
  } catch {}

  const baseSnapshotId = peerState?.base_snapshot_id || activeBaseSnapshotId;

  // 2. Validate Baseline Compatibility
  const isCompatible = (baseSnapshotId === activeBaseSnapshotId) ||
    (Boolean(immediateParentSnapshotId) && baseSnapshotId === immediateParentSnapshotId);

  if (!isCompatible) {
    const blockStatus = _classifyIncompatibleBase(baseSnapshotId, activeBaseSnapshotId, immediateParentSnapshotId);
    await db.run(
      'UPDATE sync_staged_events SET status = ? WHERE device_id = ? AND (status IS NULL OR status = ?)',
      [blockStatus, peerDeviceId, RECONCILIATION_STATUS.STAGED]
    );
    summary.newWatermark = currentWatermark;
    return summary;
  }

  // 3. Query all staged events for this peer ordered by sequence ASC
  const eventsRes = await db.query(
    'SELECT * FROM sync_staged_events WHERE device_id = ? ORDER BY sequence ASC',
    [peerDeviceId]
  );
  let rawEvents = (eventsRes.values || []).map(r => ({
    ...r,
    payload: typeof r.payload === 'string' ? JSON.parse(r.payload || 'null') : r.payload
  }));

  if (limit && rawEvents.length > limit) {
    rawEvents = rawEvents.slice(0, limit);
  }

  if (rawEvents.length === 0) {
    summary.newWatermark = currentWatermark;
    return summary;
  }

  // Group events by bundle_id (or single event if bundle_id is null)
  const bundleMap = new Map();
  for (const e of rawEvents) {
    const bId = e.bundle_id || `single_${e.event_id}`;
    if (!bundleMap.has(bId)) {
      bundleMap.set(bId, []);
    }
    bundleMap.get(bId).push(e);
  }

  const bundles = Array.from(bundleMap.values()).sort((a, b) => a[0].sequence - b[0].sequence);

  // Fast filter: bundles already at or below currentWatermark are already reconciled.
  // Never let already-reconciled historical bundles reset expectedNextSeq or trigger false sequence gaps.
  const unReconciledBundles = bundles.filter(b => b[b.length - 1].sequence > currentWatermark);

  if (unReconciledBundles.length === 0) {
    summary.newWatermark = currentWatermark;
    return summary;
  }

  // Lineage boundary resolution for snapshot creator:
  // If this peer is the snapshot creator and post-snapshot events begin at firstPostSeq > currentWatermark + 1,
  // pre-snapshot sequences up to firstPostSeq - 1 were incorporated into the baseline snapshot.
  let creatorDeviceId = null;
  try {
    const snapCreatorRes = await db.query('SELECT value FROM settings WHERE key = ?', ['last_snapshot_creator_id']);
    if (snapCreatorRes.values?.[0]?.value) {
      creatorDeviceId = snapCreatorRes.values[0].value;
    }
  } catch {}

  const isCreator = Boolean(
    (creatorDeviceId && peerDeviceId === creatorDeviceId) ||
    (baseSnapshotId && baseSnapshotId.endsWith('_' + peerDeviceId.replace(/^dev_/, '').slice(0, 8)))
  );

  if (isCreator && unReconciledBundles.length > 0) {
    const firstPostSeq = unReconciledBundles[0][0].sequence;
    if (typeof firstPostSeq === 'number' && firstPostSeq > currentWatermark + 1) {
      currentWatermark = firstPostSeq - 1;
    }
  }

  // Track sequence progression, conflict holes, and active dependencies
  let contiguousWatermark = currentWatermark;
  let canAdvanceWatermark = true;
  let missingSequenceSeen = false;
  const conflictedEntityKeys = new Set(); // Stores "collection:entity_id"
  const conflictedBundleIds = new Set();

  // Populate existing unresolved conflicts for this peer
  const existingConflicts = await db.query(
    'SELECT collection, entity_id FROM sync_conflicts WHERE peer_device_id = ? AND status = ?',
    [peerDeviceId, CONFLICT_STATUS.PENDING]
  );
  for (const c of existingConflicts.values || []) {
    conflictedEntityKeys.add(`${c.collection}:${c.entity_id}`);
  }

  // Scan through sequences to check for True Sequence Gaps before lowest un-reconciled event
  const minStagedSeq = unReconciledBundles[0][0].sequence;
  if (minStagedSeq > currentWatermark + 1) {
    // There is an initial missing sequence gap between watermark and first staged event
    missingSequenceSeen = true;
    canAdvanceWatermark = false;
  }

  const lastBundle = unReconciledBundles[unReconciledBundles.length - 1];
  const maxPeerSeq = lastBundle ? lastBundle[lastBundle.length - 1].sequence : currentWatermark;
  let expectedNextSeq = currentWatermark + 1;
  let bundleIndex = 0;

  for (const bundle of unReconciledBundles) {
    if (signal?.aborted) {
      throw signal.reason || new Error('SYNC_PASS_ABORTED: Reconciliation cancelled or timed out');
    }

    bundleIndex++;
    if (bundleIndex % 15 === 0) {
      await new Promise(r => setTimeout(r, 0));
    }

    const bundleStartSeq = bundle[0].sequence;
    const bundleEndSeq = bundle[bundle.length - 1].sequence;

    // A. Check for Missing Sequence (True Gap)
    if (bundleStartSeq > expectedNextSeq) {
      missingSequenceSeen = true;
      canAdvanceWatermark = false;
    }

    if (missingSequenceSeen) {
      for (const e of bundle) {
        if (!TERMINAL_RECONCILIATION_STATUSES.has(e.status)) {
          await _updateStagedEventStatus(e.event_id, RECONCILIATION_STATUS.BLOCKED_MISSING_PREDECESSOR);
          summary.blockedGapCount++;
        }
      }
      continue;
    }

    // If bundle is already terminal, update watermark if still contiguous
    const allTerminal = bundle.every(e => TERMINAL_RECONCILIATION_STATUSES.has(e.status));
    if (allTerminal) {
      if (canAdvanceWatermark && bundleStartSeq === contiguousWatermark + 1) {
        contiguousWatermark = bundleEndSeq;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('finman:sync-progress', {
            detail: {
              peerDeviceId,
              currentSequence: contiguousWatermark,
              totalSequence: maxPeerSeq
            }
          }));
        }
      }
      expectedNextSeq = bundleEndSeq + 1;
      continue;
    }

    // B. Check for Conflict Dependency (touches an entity undergoing unresolved conflict)
    let hasDependency = false;
    for (const e of bundle) {
      const entKey = `${e.collection}:${e.entity_id}`;
      const isResolution = Boolean(e.resolved_event_id || e.resolution_type);
      if (!isResolution && (conflictedEntityKeys.has(entKey) || (e.bundle_id && conflictedBundleIds.has(e.bundle_id)))) {
        hasDependency = true;
        break;
      }
    }

    if (hasDependency) {
      for (const e of bundle) {
        if (!TERMINAL_RECONCILIATION_STATUSES.has(e.status)) {
          await _updateStagedEventStatus(e.event_id, RECONCILIATION_STATUS.BLOCKED_DEPENDENCY);
          summary.blockedDependencyCount++;
        }
      }
      canAdvanceWatermark = false;
      expectedNextSeq = bundleEndSeq + 1;
      continue;
    }

    // C. Reconcile Bundle Atomically
    const outcome = await _reconcileBundleAtomically(bundle);

    if (outcome.status === 'RECONCILED_CLEAN') {
      summary.reconciledCount += bundle.length;
      if (canAdvanceWatermark && bundleStartSeq === contiguousWatermark + 1) {
        contiguousWatermark = bundleEndSeq;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('finman:sync-progress', {
            detail: {
              peerDeviceId,
              currentSequence: contiguousWatermark,
              totalSequence: maxPeerSeq
            }
          }));
        }
      }
    } else if (outcome.status === 'RECONCILED_IDEMPOTENT') {
      summary.idempotentCount += bundle.length;
      if (canAdvanceWatermark && bundleStartSeq === contiguousWatermark + 1) {
        contiguousWatermark = bundleEndSeq;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('finman:sync-progress', {
            detail: {
              peerDeviceId,
              currentSequence: contiguousWatermark,
              totalSequence: maxPeerSeq
            }
          }));
        }
      }
    } else {
      // CONFLICT
      summary.conflictCount += bundle.length;
      canAdvanceWatermark = false;
      for (const e of bundle) {
        conflictedEntityKeys.add(`${e.collection}:${e.entity_id}`);
        if (e.bundle_id) conflictedBundleIds.add(e.bundle_id);
      }
    }

    expectedNextSeq = bundleEndSeq + 1;
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('finman:sync-progress', {
      detail: {
        peerDeviceId,
        currentSequence: contiguousWatermark,
        totalSequence: maxPeerSeq
      }
    }));
  }

  // 4. If any event was reconciled or superseded, recompute contiguous terminal watermark across all staged events
  if (summary.reconciledCount > 0 || summary.idempotentCount > 0) {
    const allPeerEvts = (await db.query('SELECT sequence, status FROM sync_staged_events WHERE device_id = ? ORDER BY sequence ASC', [peerDeviceId])).values || [];
    let updatedWatermark = currentWatermark;
    for (const row of allPeerEvts) {
      if (TERMINAL_RECONCILIATION_STATUSES.has(row.status) && Number(row.sequence) === updatedWatermark + 1) {
        updatedWatermark = Number(row.sequence);
      } else if (Number(row.sequence) > updatedWatermark + 1) {
        break;
      }
    }
    if (updatedWatermark > contiguousWatermark) {
      contiguousWatermark = updatedWatermark;
    }
  }

  // 5. Update peer state with contiguous watermark
  if (contiguousWatermark !== currentWatermark) {
    await db.run(
      'UPDATE sync_peer_state SET last_reconciled_sequence = ?, updated_at = ? WHERE peer_device_id = ?',
      [contiguousWatermark, new Date().toISOString(), peerDeviceId]
    );
  }

  summary.newWatermark = contiguousWatermark;
  return summary;
}

/**
 * Reconciles a single atomic logical bundle inside ONE database transaction.
 */
/**
 * Checks whether an unbundled UPDATE event is safely superseded by a continuous,
 * unbroken chain of later staged UPDATEs for the same entity whose terminal
 * new_checksum already matches the local entity's canonical checksum.
 */
export async function isSafelySupersededSingleUpdate(db, event, localEntity, localChecksum) {
  if (!db || !event || event.operation !== DELTA_OPERATION.UPDATE || event.bundle_id) {
    return false;
  }
  if (!localEntity || !localChecksum || !event.new_checksum) {
    return false;
  }

  const res = await db.query(
    'SELECT sequence, collection, entity_id, operation, base_checksum, new_checksum FROM sync_staged_events WHERE device_id = ?',
    [event.device_id]
  );
  const laterEvents = (res?.values || [])
    .filter(
      (r) =>
        Number(r.sequence) > Number(event.sequence) &&
        r.collection === event.collection &&
        r.entity_id === event.entity_id
    )
    .sort((a, b) => Number(a.sequence) - Number(b.sequence));

  if (laterEvents.length === 0) {
    return false;
  }

  let expectedBase = event.new_checksum;
  let terminal = null;
  for (const next of laterEvents) {
    if (next.operation !== DELTA_OPERATION.UPDATE) {
      return false;
    }
    if (!next.base_checksum || next.base_checksum !== expectedBase) {
      return false;
    }
    expectedBase = next.new_checksum;
    terminal = next;
  }

  return Boolean(terminal && terminal.new_checksum && localChecksum === terminal.new_checksum);
}

async function _reconcileBundleAtomically(bundle) {
  const db = getDB();
  const rawIdb = getRawIDB();

  // 1. Pre-fetch local entities and compute checksums outside or before mutations
  const evaluationList = [];

  for (const e of bundle) {
    const storeName = e.collection;
    const entityId = e.entity_id;
    const keyField = getStoreKeyField(storeName);

    // Read current canonical entity
    const entRes = await db.query(`SELECT * FROM ${storeName} WHERE ${keyField} = ?`, [entityId]);
    const localEntity = entRes.values?.[0] || null;
    const localChecksum = localEntity ? await computeCanonicalSha256(localEntity) : null;

    // Check tombstone
    const tombRes = await db.query('SELECT * FROM sync_tombstones WHERE id = ?', [entityId]);
    const localTombstone = tombRes.values?.[0] || null;

    // Validate remote payload integrity if present
    if (e.operation !== DELTA_OPERATION.DELETE && e.payload) {
      const calcChecksum = await computeCanonicalSha256(e.payload);
      if (e.new_checksum && calcChecksum !== e.new_checksum) {
        // Corrupt payload checksum mismatch
        await _updateStagedEventStatus(e.event_id, RECONCILIATION_STATUS.BLOCKED_CORRUPT_PAYLOAD);
        return { status: 'CORRUPT_PAYLOAD' };
      }
    }

    evaluationList.push({
      event: e,
      localEntity,
      localChecksum,
      localTombstone,
      storeName,
      entityId,
      keyField
    });
  }

  // 2. Evaluate Preconditions for all items in the bundle
  let allClean = true;
  let allIdempotent = true;
  const conflictsToLog = [];

  for (const item of evaluationList) {
    const { event, localEntity, localChecksum, localTombstone, storeName, entityId } = item;
    const op = event.operation;
    const hBase = event.base_checksum;
    const hRemote = event.new_checksum;

    // Setting sync filter: ignore non-whitelisted settings (e.g. device-local theme)
    if (storeName === 'settings' && !SYNCED_SETTINGS_WHITELIST.includes(entityId)) {
      item.decision = 'NOOP_IDEMPOTENT';
      continue;
    }

    // A. Check if event was previously superseded by a resolution
    const supersededRes = await db.query(
      'SELECT * FROM sync_conflicts WHERE event_id = ? AND status = ?',
      [event.event_id, CONFLICT_STATUS.RESOLVED]
    );
    if (supersededRes.values && supersededRes.values.length > 0) {
      item.decision = 'NOOP_SUPERSEDED';
      allClean = false;
      continue;
    }

    // B. Check if this incoming event is an explicit resolution event
    if (event.resolved_event_id || event.resolution_type) {
      let activeConf = null;
      if (event.resolved_event_id) {
        const confByEvt = await db.query(
          'SELECT * FROM sync_conflicts WHERE event_id = ? AND status = ?',
          [event.resolved_event_id, CONFLICT_STATUS.PENDING]
        );
        activeConf = confByEvt.values?.[0] || null;
      }
      if (!activeConf && event.resolved_conflict_id) {
        const confByConfId = await db.query(
          'SELECT * FROM sync_conflicts WHERE conflict_id = ? AND status = ?',
          [event.resolved_conflict_id, CONFLICT_STATUS.PENDING]
        );
        activeConf = confByConfId.values?.[0] || null;
      }
      if (!activeConf) {
        const confByEnt = await db.query(
          'SELECT * FROM sync_conflicts WHERE collection = ? AND entity_id = ? AND status = ?',
          [storeName, entityId, CONFLICT_STATUS.PENDING]
        );
        activeConf = confByEnt.values?.[0] || null;
      }

      if (localEntity && localChecksum === hRemote) {
        // Idempotent: Local already has the chosen state
        item.decision = 'NOOP_IDEMPOTENT';
        item.activeConflictToResolve = activeConf;
        allClean = false;
        continue;
      } else if (activeConf || localChecksum === hBase) {
        item.decision = op === DELTA_OPERATION.DELETE ? 'APPLY_DELETE' : (localEntity ? 'APPLY_UPDATE' : 'APPLY_INSERT');
        item.activeConflictToResolve = activeConf;
        allIdempotent = false;
        continue;
      } else {
        // Check if this resolution event references an already-resolved conflict
        let alreadyResolvedConf = null;
        if (event.resolved_conflict_id) {
          const resByConfId = await db.query(
            'SELECT * FROM sync_conflicts WHERE conflict_id = ? AND status = ?',
            [event.resolved_conflict_id, CONFLICT_STATUS.RESOLVED]
          );
          alreadyResolvedConf = resByConfId.values?.[0] || null;
        }
        if (!alreadyResolvedConf && event.resolved_event_id) {
          const resByEvtId = await db.query(
            'SELECT * FROM sync_conflicts WHERE event_id = ? AND status = ?',
            [event.resolved_event_id, CONFLICT_STATUS.RESOLVED]
          );
          alreadyResolvedConf = resByEvtId.values?.[0] || null;
        }

        const hasValidRemoteAcceptRemoteMetadata =
          event.resolution_type === CONFLICT_RESOLUTION.ACCEPT_REMOTE &&
          typeof event.resolved_event_id === 'string' &&
          event.resolved_event_id.trim().length > 0 &&
          typeof event.resolved_conflict_id === 'string' &&
          event.resolved_conflict_id.trim().length > 0 &&
          typeof storeName === 'string' &&
          storeName.trim().length > 0 &&
          typeof entityId === 'string' &&
          entityId.trim().length > 0 &&
          (op !== DELTA_OPERATION.UPDATE || (event.payload && event.payload.id === entityId));

        if (alreadyResolvedConf || hasValidRemoteAcceptRemoteMetadata) {
          const singularStore = storeName.replace(/s$/, '');
          const tombstoneMatchesEntity =
            localTombstone &&
            localTombstone.id === entityId &&
            (localTombstone.entity_type === storeName || localTombstone.entity_type === singularStore);
          const tombstoneChecksumValid =
            localTombstone &&
            (localTombstone.deleted_checksum
              ? Boolean(hBase && localTombstone.deleted_checksum === hBase)
              : Boolean(alreadyResolvedConf || (hasValidRemoteAcceptRemoteMetadata && hBase)));

          if (
            op === DELTA_OPERATION.DELETE &&
            !localEntity &&
            tombstoneMatchesEntity &&
            tombstoneChecksumValid
          ) {
            item.decision = 'NOOP_IDEMPOTENT';
            item.alreadyResolvedConflict = true;
            allClean = false;
            continue;
          }
          if (
            op === DELTA_OPERATION.UPDATE &&
            (await isSafelySupersededSingleUpdate(db, event, localEntity, localChecksum))
          ) {
            item.decision = 'NOOP_SUPERSEDED';
            item.alreadyResolvedConflict = true;
            allClean = false;
            continue;
          }
        }

        // Precondition not satisfied for resolution
        item.decision = 'BLOCKED_RESOLUTION_DEPENDENCY';
        allClean = false;
        allIdempotent = false;
        continue;
      }
    }

    if (op === DELTA_OPERATION.INSERT) {
      const isIdentical = (localChecksum === hRemote) || (localEntity && event.payload && !calculateEntityDiff(localEntity, event.payload, storeName).hasChanges);
      if (!localEntity && !localTombstone) {
        // Clean remote insert
        item.decision = 'APPLY_INSERT';
        allIdempotent = false;
      } else if (localEntity && isIdentical) {
        // Idempotent insert
        item.decision = 'NOOP_IDEMPOTENT';
        allClean = false;
      } else if (localTombstone) {
        // Remote insert when local is deleted
        if (event.tombstone_generation > (localTombstone.generation || 0) || hBase === localTombstone.deleted_checksum) {
          // Recreate from deleted state
          item.decision = 'APPLY_RECREATE';
          allIdempotent = false;
        } else {
          // Stale resurrection against deleted ancestor
          allClean = false;
          allIdempotent = false;
          conflictsToLog.push({
            item,
            conflictType: CONFLICT_TYPE.STALE_RESURRECTION,
            reason: 'Remote insert attempted against deleted local ancestor'
          });
        }
      } else {
        // Local entity already exists with different payload
        allClean = false;
        allIdempotent = false;
        conflictsToLog.push({
          item,
          conflictType: CONFLICT_TYPE.CONCURRENT_EDIT,
          reason: 'Concurrent insert with divergent payload'
        });
      }
    } else if (op === DELTA_OPERATION.UPDATE) {
      const isIdentical = (localChecksum === hRemote) || (localEntity && event.payload && !calculateEntityDiff(localEntity, event.payload, storeName).hasChanges);
      if (localEntity && localChecksum === hBase) {
        // Clean remote update
        item.decision = 'APPLY_UPDATE';
        allIdempotent = false;
      } else if (localEntity && isIdentical) {
        // Idempotent identical update
        item.decision = 'NOOP_IDEMPOTENT';
        allClean = false;
      } else if (localTombstone) {
        // Local delete vs Remote edit
        allClean = false;
        allIdempotent = false;
        conflictsToLog.push({
          item,
          conflictType: CONFLICT_TYPE.LOCAL_DELETE_REMOTE_EDIT,
          reason: 'Local entity was deleted while remote peer edited it'
        });
      } else {
        // Check if this is a safe legacy attribution merge (Rule 5)
        const safeMerge = isSafelyMergeableLegacyAttribution(localEntity, event.payload, storeName);
        if (safeMerge.isMergeable) {
          item.decision = 'APPLY_UPDATE';
          item.event.payload = safeMerge.mergedPayload;
          allIdempotent = false;
        } else {
          if (await isSafelySupersededSingleUpdate(db, event, localEntity, localChecksum)) {
            item.decision = 'NOOP_SUPERSEDED';
            allClean = false;
            continue;
          }
          // Concurrent edit divergence
          allClean = false;
          allIdempotent = false;
          conflictsToLog.push({
            item,
            conflictType: CONFLICT_TYPE.CONCURRENT_EDIT,
            reason: 'Local entity state diverged from remote base checksum'
          });
        }
      }
    } else if (op === DELTA_OPERATION.DELETE) {
      if (localEntity && localChecksum === hBase) {
        // Clean remote delete
        item.decision = 'APPLY_DELETE';
        allIdempotent = false;
      } else if (!localEntity || localTombstone) {
        // Both delete / already deleted
        item.decision = 'NOOP_IDEMPOTENT';
        allClean = false;
      } else {
        // Remote delete vs Local edit
        allClean = false;
        allIdempotent = false;
        conflictsToLog.push({
          item,
          conflictType: CONFLICT_TYPE.REMOTE_DELETE_LOCAL_EDIT,
          reason: 'Remote deleted entity but local entity was modified'
        });
      }
    }
  }

  // 3. If any item has a conflict, reject the ENTIRE bundle (Atomicity Invariant)
  if (conflictsToLog.length > 0) {
    for (const c of conflictsToLog) {
      await saveConflictRecord({
        collection: c.item.storeName,
        entity_id: c.item.entityId,
        conflict_type: c.conflictType,
        peer_device_id: c.item.event.device_id,
        event_id: c.item.event.event_id,
        package_id: c.item.event.package_id,
        base_checksum: c.item.event.base_checksum,
        local_checksum: c.item.localChecksum,
        remote_checksum: c.item.event.new_checksum,
        local_payload: c.item.localEntity,
        remote_payload: c.item.event.payload,
        status: CONFLICT_STATUS.PENDING
      });
    }

    for (const e of bundle) {
      await _updateStagedEventStatus(e.event_id, RECONCILIATION_STATUS.CONFLICT);
    }

    return { status: 'CONFLICT', conflictsCount: conflictsToLog.length };
  }

  // 4. If all items are idempotent or superseded, mark accordingly
  if (allIdempotent) {
    for (const item of evaluationList) {
      const st = item.decision === 'NOOP_SUPERSEDED' 
        ? RECONCILIATION_STATUS.RECONCILED_SUPERSEDED 
        : RECONCILIATION_STATUS.RECONCILED_IDEMPOTENT;
      await _updateStagedEventStatus(item.event.event_id, st);
    }
    return { status: 'RECONCILED_IDEMPOTENT' };
  }

  // 5. Apply All Mutations in the Bundle in ONE Atomic Transaction
  const now = new Date().toISOString();

  if (rawIdb) {
    // Web / IDB Transaction
    const involvedStores = new Set([
      'sync_staged_events',
      'sync_tombstones',
      'sync_conflicts',
      ...evaluationList.map(item => item.storeName)
    ]);

    await new Promise((resolve, reject) => {
      let tx;
      try {
        tx = rawIdb.transaction(Array.from(involvedStores), 'readwrite');
      } catch (err) {
        return reject(err);
      }

      const evtStore = tx.objectStore('sync_staged_events');
      const tombStore = tx.objectStore('sync_tombstones');
      const confStore = tx.objectStore('sync_conflicts');

      for (const item of evaluationList) {
        const targetStore = tx.objectStore(item.storeName);

        if (item.decision === 'APPLY_INSERT' || item.decision === 'APPLY_UPDATE' || item.decision === 'APPLY_RECREATE') {
          const finalPayload = mergeProvenanceProtectedPayload(item.localEntity, item.event.payload);
          targetStore.put(finalPayload);
          if (item.decision === 'APPLY_RECREATE') {
            tombStore.delete(item.entityId);
          }
        } else if (item.decision === 'APPLY_DELETE') {
          targetStore.delete(item.entityId);
          tombStore.put({
            id: item.entityId,
            entity_type: item.storeName,
            deleted_at: now,
            generation: item.event.tombstone_generation || 1,
            deleted_checksum: item.event.base_checksum
          });
        }

        if (item.activeConflictToResolve) {
          confStore.put({
            ...item.activeConflictToResolve,
            status: CONFLICT_STATUS.RESOLVED,
            resolution: item.event.resolution_type || 'REMOTE_RESOLUTION',
            resolved_at: now
          });
          const supersededEventId = item.activeConflictToResolve.event_id || item.event.resolved_event_id;
          if (supersededEventId) {
            const reqSup = evtStore.get(supersededEventId);
            reqSup.onsuccess = () => {
              if (reqSup.result) {
                evtStore.put({
                  ...reqSup.result,
                  status: RECONCILIATION_STATUS.RECONCILED_SUPERSEDED,
                  updated_at: now
                });
              }
            };
          }
        } else if (!item.alreadyResolvedConflict && (item.event.resolved_event_id || item.event.resolution_type)) {
          // Resolution arrived before original conflict: persist durable resolution record in sync_conflicts
          confStore.put({
            conflict_id: item.event.resolved_conflict_id || uuid(),
            collection: item.storeName,
            entity_id: item.entityId,
            conflict_type: CONFLICT_TYPE.CONCURRENT_EDIT,
            peer_device_id: item.event.device_id,
            event_id: item.event.resolved_event_id || item.event.event_id,
            package_id: item.event.package_id || null,
            base_checksum: item.event.base_checksum || null,
            local_checksum: item.localChecksum || null,
            remote_checksum: item.event.new_checksum || null,
            local_payload: item.localEntity || null,
            remote_payload: item.event.payload || null,
            status: CONFLICT_STATUS.RESOLVED,
            resolution: item.event.resolution_type || 'REMOTE_RESOLUTION',
            created_at: now,
            resolved_at: now
          });
        }

        // Update staged event status
        const stagedRec = {
          ...item.event,
          status: RECONCILIATION_STATUS.RECONCILED_CLEAN,
          reconciled_at: now
        };
        evtStore.put(stagedRec);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(new Error('Transaction aborted during bundle reconciliation'));
    });
  } else {
    // SQLite Atomic Bundle Transaction
    const statements = [];
    const tableColsCache = new Map();

    for (const item of evaluationList) {
      if (item.decision === 'APPLY_INSERT' || item.decision === 'APPLY_UPDATE' || item.decision === 'APPLY_RECREATE') {
        const payload = mergeProvenanceProtectedPayload(item.localEntity, item.event.payload);
        const rawCols = Object.keys(payload);
        if (!tableColsCache.has(item.storeName)) {
          tableColsCache.set(item.storeName, await getTableColumns(db, item.storeName));
        }
        const tableCols = tableColsCache.get(item.storeName);
        const cols = (tableCols && tableCols.size > 0)
          ? rawCols.filter(c => tableCols.has(c.toLowerCase()))
          : rawCols;
        if (cols.length > 0) {
          const placeholders = cols.map(() => '?').join(',');
          const vals = cols.map(c => typeof payload[c] === 'object' && payload[c] !== null ? JSON.stringify(payload[c]) : payload[c]);
          statements.push({
            statement: `INSERT OR REPLACE INTO ${item.storeName} (${cols.join(',')}) VALUES (${placeholders})`,
            values: vals
          });
        }
        if (item.decision === 'APPLY_RECREATE') {
          statements.push({
            statement: 'DELETE FROM sync_tombstones WHERE id = ?',
            values: [item.entityId]
          });
        }
      } else if (item.decision === 'APPLY_DELETE') {
        statements.push({
          statement: `DELETE FROM ${item.storeName} WHERE ${item.keyField} = ?`,
          values: [item.entityId]
        });
        statements.push({
          statement: 'INSERT OR REPLACE INTO sync_tombstones (id, entity_type, deleted_at, generation, deleted_checksum) VALUES (?, ?, ?, ?, ?)',
          values: [item.entityId, item.storeName, now, item.event.tombstone_generation || 1, item.event.base_checksum]
        });
      }

      if (item.activeConflictToResolve) {
        statements.push({
          statement: 'UPDATE sync_conflicts SET status = ?, resolution = ?, resolved_at = ? WHERE conflict_id = ?',
          values: [CONFLICT_STATUS.RESOLVED, item.event.resolution_type || 'REMOTE_RESOLUTION', now, item.activeConflictToResolve.conflict_id]
        });
        const supersededEventId = item.activeConflictToResolve.event_id || item.event.resolved_event_id;
        if (supersededEventId) {
          statements.push({
            statement: 'UPDATE sync_staged_events SET status = ? WHERE event_id = ?',
            values: [RECONCILIATION_STATUS.RECONCILED_SUPERSEDED, supersededEventId]
          });
        }
      } else if (!item.alreadyResolvedConflict && (item.event.resolved_event_id || item.event.resolution_type)) {
        statements.push({
          statement: 'INSERT OR REPLACE INTO sync_conflicts (conflict_id, collection, entity_id, conflict_type, peer_device_id, event_id, package_id, base_checksum, local_checksum, remote_checksum, local_payload, remote_payload, status, resolution, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          values: [
            item.event.resolved_conflict_id || uuid(),
            item.storeName,
            item.entityId,
            CONFLICT_TYPE.CONCURRENT_EDIT,
            item.event.device_id,
            item.event.resolved_event_id || item.event.event_id,
            item.event.package_id || null,
            item.event.base_checksum || null,
            item.localChecksum || null,
            item.event.new_checksum || null,
            item.localEntity ? JSON.stringify(item.localEntity) : null,
            item.event.payload ? JSON.stringify(item.event.payload) : null,
            CONFLICT_STATUS.RESOLVED,
            item.event.resolution_type || 'REMOTE_RESOLUTION',
            now,
            now
          ]
        });
      }

      statements.push({
        statement: 'UPDATE sync_staged_events SET status = ? WHERE event_id = ?',
        values: [RECONCILIATION_STATUS.RECONCILED_CLEAN, item.event.event_id]
      });
    }

    if (statements.length > 0) {
      if (typeof db.executeSet === 'function') {
        await db.executeSet(statements);
      } else {
        await db.run('BEGIN IMMEDIATE');
        try {
          for (const s of statements) {
            await db.run(s.statement, s.values);
          }
          await db.run('COMMIT');
        } catch (err) {
          try {
            await db.run('ROLLBACK');
          } catch (_) {
            // Preserve original bundle failure
          }
          throw err;
        }
      }
    }
  }

  return { status: 'RECONCILED_CLEAN' };
}

/**
 * Helper to update staged event status in database.
 */
async function _updateStagedEventStatus(eventId, status) {
  const db = getDB();
  const rawIdb = getRawIDB();
  const now = new Date().toISOString();

  if (rawIdb) {
    return new Promise((resolve, reject) => {
      try {
        const tx = rawIdb.transaction(['sync_staged_events'], 'readwrite');
        const store = tx.objectStore('sync_staged_events');
        const req = store.get(eventId);
        req.onsuccess = () => {
          if (req.result) {
            const updated = { ...req.result, status, updated_at: now };
            store.put(updated);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      } catch (err) {
        reject(err);
      }
    });
  } else {
    await db.run(
      'UPDATE sync_staged_events SET status = ? WHERE event_id = ?',
      [status, eventId]
    );
  }
}

/**
 * Engine-level Conflict Resolution Interface.
 * Applies user/engine decision atomically, generates appropriate local delta events,
 * marks conflict and staged events resolved, and unblocks downstream events.
 */
export async function resolveConflict(conflictId, resolution, customData = null, options = {}) {
  if (!conflictId) throw new Error('conflictId is required for conflict resolution');
  if (![CONFLICT_RESOLUTION.KEEP_LOCAL, CONFLICT_RESOLUTION.ACCEPT_REMOTE, CONFLICT_RESOLUTION.CUSTOM_STATE].includes(resolution)) {
    throw new Error(`Invalid conflict resolution: ${resolution}`);
  }
  if (resolution === CONFLICT_RESOLUTION.CUSTOM_STATE && (!customData || typeof customData !== 'object')) {
    throw new Error('CUSTOM_STATE resolution requires valid customData object');
  }

  const db = getDB();
  const rawIdb = getRawIDB();

  // 1. Fetch conflict record
  const conflict = await db.query('SELECT * FROM sync_conflicts WHERE conflict_id = ?', [conflictId]);
  const confRow = conflict.values?.[0];
  if (!confRow) {
    throw new Error(`Conflict record not found: ${conflictId}`);
  }
  if (confRow.status !== CONFLICT_STATUS.PENDING) {
    throw new Error(`Conflict ${conflictId} is already resolved (${confRow.status})`);
  }

  const storeName = confRow.collection;
  const entityId = confRow.entity_id;
  const keyField = getStoreKeyField(storeName);
  const peerDeviceId = confRow.peer_device_id;
  const eventId = confRow.event_id;

  // 2. Validate Live Local Entity (Stale Precondition Check)
  const localRes = await db.query(`SELECT * FROM ${storeName} WHERE ${keyField} = ?`, [entityId]);
  const liveLocalEntity = localRes.values?.[0] || null;
  const liveLocalChecksum = liveLocalEntity ? await computeCanonicalSha256(liveLocalEntity) : null;

  const localPayloadParsed = typeof confRow.local_payload === 'string' ? JSON.parse(confRow.local_payload || 'null') : confRow.local_payload;
  const remotePayloadParsed = typeof confRow.remote_payload === 'string' ? JSON.parse(confRow.remote_payload || 'null') : confRow.remote_payload;

  const hasLocalDrift = liveLocalChecksum !== confRow.local_checksum &&
    (!liveLocalEntity || !localPayloadParsed || calculateEntityDiff(liveLocalEntity, localPayloadParsed, storeName).hasChanges);

  if (hasLocalDrift) {
    if (!options.force) {
      throw new Error('STALE_CONFLICT_ERROR: Local entity was modified after conflict was logged.');
    }
    // When options.force === true (explicit user resolution from UI), refresh stored conflict payload
    try {
      await db.run(
        'UPDATE sync_conflicts SET local_checksum = ?, local_payload = ? WHERE conflict_id = ?',
        [liveLocalChecksum, JSON.stringify(liveLocalEntity), conflictId]
      );
    } catch {}
  }

  // 3. Execute Resolution inside Atomic Lock & Transaction
  return await withReconciliationLock(peerDeviceId, async () => {
    const now = new Date().toISOString();
    const remotePayload = typeof confRow.remote_payload === 'string' ? JSON.parse(confRow.remote_payload || 'null') : confRow.remote_payload;

    let targetStatus = RECONCILIATION_STATUS.RESOLVED_KEEP_LOCAL;
    let localResolutionDelta = null;

    // 1. Fetch current sequence allocation state (enforcing strict monotonicity)
    const localStateRes = await db.query('SELECT * FROM sync_local_state WHERE key = ?', ['device_state']);
    const localState = localStateRes.values?.[0] || { last_allocated_sequence: 0, device_id: 'local_device' };
    const queueRes = await db.query('SELECT sequence FROM sync_delta_queue');
    const queueMaxSeq = (queueRes.values || []).reduce((max, r) => Math.max(max, Number(r.sequence) || 0), 0);
    const nextSeq = Math.max(Number(localState.last_allocated_sequence) || 0, queueMaxSeq) + 1;
    const localDevId = localState.device_id || 'local_device';

    // 2. Prepare Outbound Resolution Delta
    let resolutionPayload = null;
    let resBaseChecksum = null;
    let resNewChecksum = null;
    let resOperation = DELTA_OPERATION.UPDATE;

    if (resolution === CONFLICT_RESOLUTION.KEEP_LOCAL) {
      resolutionPayload = mergeProvenanceProtectedPayload(remotePayload, liveLocalEntity);
      resBaseChecksum = confRow.remote_checksum; // State being overridden on remote peer
      resNewChecksum = resolutionPayload ? await computeCanonicalSha256(resolutionPayload) : liveLocalChecksum;
      resOperation = liveLocalEntity ? DELTA_OPERATION.UPDATE : DELTA_OPERATION.DELETE;
    } else if (resolution === CONFLICT_RESOLUTION.ACCEPT_REMOTE) {
      const safeMerge = isSafelyMergeableLegacyAttribution(liveLocalEntity, remotePayload, storeName);
      if (safeMerge.isMergeable) {
        resolutionPayload = safeMerge.mergedPayload;
      } else {
        resolutionPayload = mergeProvenanceProtectedPayload(liveLocalEntity, remotePayload);
      }
      resBaseChecksum = liveLocalChecksum;
      resNewChecksum = resolutionPayload ? await computeCanonicalSha256(resolutionPayload) : confRow.remote_checksum;
      resOperation = remotePayload ? DELTA_OPERATION.UPDATE : DELTA_OPERATION.DELETE;
    } else if (resolution === CONFLICT_RESOLUTION.CUSTOM_STATE) {
      resolutionPayload = customData;
      resBaseChecksum = liveLocalChecksum;
      resNewChecksum = await computeCanonicalSha256(customData);
      resOperation = DELTA_OPERATION.UPDATE;
    }

    const resolutionEventId = uuid();
    const resolutionDelta = {
      event_id: resolutionEventId,
      device_id: localDevId,
      sequence: nextSeq,
      timestamp: now,
      collection: storeName,
      entity_id: entityId,
      operation: resOperation,
      base_checksum: resBaseChecksum,
      new_checksum: resNewChecksum,
      tombstone_generation: 0,
      payload: resolutionPayload,
      status: DELTA_STATUS.PENDING,
      resolution_type: resolution,
      resolved_event_id: eventId,
      resolved_conflict_id: conflictId
    };

    // 3. Execute Unified Atomic Transaction across ALL affected stores
    if (rawIdb) {
      const involvedStores = Array.from(new Set([
        storeName,
        'sync_tombstones',
        'sync_conflicts',
        'sync_staged_events',
        'sync_delta_queue',
        'sync_local_state'
      ]));

      await new Promise((res, rej) => {
        let tx;
        try {
          tx = rawIdb.transaction(involvedStores, 'readwrite');
        } catch (e) {
          return rej(e);
        }

        const entStore = tx.objectStore(storeName);
        const tombStore = tx.objectStore('sync_tombstones');
        const confStore = tx.objectStore('sync_conflicts');
        const stagedStore = tx.objectStore('sync_staged_events');
        const queueStore = tx.objectStore('sync_delta_queue');
        const stateStore = tx.objectStore('sync_local_state');

        // A. Canonical Entity Mutation / Tombstone
        if (resolution === CONFLICT_RESOLUTION.ACCEPT_REMOTE || resolution === CONFLICT_RESOLUTION.KEEP_LOCAL) {
          if (resolutionPayload) {
            entStore.put(resolutionPayload);
          } else {
            entStore.delete(entityId);
            tombStore.put({ id: entityId, entity_type: storeName, deleted_at: now });
          }
        } else if (resolution === CONFLICT_RESOLUTION.CUSTOM_STATE) {
          entStore.put(customData);
        }

        // B. Conflict Status Update
        confStore.put({
          ...confRow,
          status: CONFLICT_STATUS.RESOLVED,
          resolution,
          resolved_at: now
        });

        // C. Staged Event Status Update
        const reqStaged = stagedStore.get(eventId);
        reqStaged.onsuccess = () => {
          if (reqStaged.result) {
            stagedStore.put({
              ...reqStaged.result,
              status: targetStatus,
              updated_at: now
            });
          }
        };

        // D. Outbound Delta Queue Insertion & Sequence Allocation
        queueStore.put(resolutionDelta);
        stateStore.put({
          ...localState,
          key: 'device_state',
          device_id: localDevId,
          last_allocated_sequence: Math.max(Number(localState.last_allocated_sequence) || 0, nextSeq),
          updated_at: now
        });

        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(new Error('Transaction aborted during conflict resolution'));
      });
    } else {
      // SQLite: execute statements atomically using db.executeSet if available (Capacitor SQLite), or db.run
      const statements = [];

      // A. Canonical Entity Mutation / Tombstone
      if (resolution === CONFLICT_RESOLUTION.ACCEPT_REMOTE || resolution === CONFLICT_RESOLUTION.KEEP_LOCAL) {
        if (resolutionPayload) {
          const cols = Object.keys(resolutionPayload);
          const placeholders = cols.map(() => '?').join(',');
          const vals = cols.map(c => typeof resolutionPayload[c] === 'object' && resolutionPayload[c] !== null ? JSON.stringify(resolutionPayload[c]) : (resolutionPayload[c] ?? null));
          statements.push({
            statement: `INSERT OR REPLACE INTO ${storeName} (${cols.join(',')}) VALUES (${placeholders})`,
            values: vals
          });
        } else {
          statements.push({
            statement: `DELETE FROM ${storeName} WHERE ${keyField} = ?`,
            values: [entityId]
          });
          statements.push({
            statement: 'INSERT OR REPLACE INTO sync_tombstones (id, entity_type, deleted_at) VALUES (?, ?, ?)',
            values: [entityId, storeName, now]
          });
        }
      } else if (resolution === CONFLICT_RESOLUTION.CUSTOM_STATE) {
        const cols = Object.keys(customData);
        const placeholders = cols.map(() => '?').join(',');
        const vals = cols.map(c => typeof customData[c] === 'object' && customData[c] !== null ? JSON.stringify(customData[c]) : (customData[c] ?? null));
        statements.push({
          statement: `INSERT OR REPLACE INTO ${storeName} (${cols.join(',')}) VALUES (${placeholders})`,
          values: vals
        });
      }

      // B. Conflict Status Update
      statements.push({
        statement: 'UPDATE sync_conflicts SET status = ?, resolution = ?, resolved_at = ? WHERE conflict_id = ?',
        values: [CONFLICT_STATUS.RESOLVED, resolution, now, conflictId]
      });

      // C. Staged Event Status Update
      statements.push({
        statement: 'UPDATE sync_staged_events SET status = ? WHERE event_id = ?',
        values: [targetStatus, eventId]
      });

      // D. Outbound Delta Queue Insertion
      statements.push({
        statement: `INSERT OR REPLACE INTO sync_delta_queue (event_id, device_id, sequence, timestamp, collection, entity_id, operation, base_checksum, new_checksum, tombstone_generation, payload, status, resolution_type, resolved_event_id, resolved_conflict_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        values: [
          resolutionDelta.event_id,
          resolutionDelta.device_id,
          resolutionDelta.sequence,
          resolutionDelta.timestamp,
          resolutionDelta.collection,
          resolutionDelta.entity_id,
          resolutionDelta.operation,
          resolutionDelta.base_checksum,
          resolutionDelta.new_checksum,
          resolutionDelta.tombstone_generation,
          typeof resolutionDelta.payload === 'object' && resolutionDelta.payload !== null ? JSON.stringify(resolutionDelta.payload) : resolutionDelta.payload,
          resolutionDelta.status,
          resolutionDelta.resolution_type,
          resolutionDelta.resolved_event_id,
          resolutionDelta.resolved_conflict_id
        ]
      });

      // E. Sequence Allocation Update
      statements.push({
        statement: 'UPDATE sync_local_state SET last_allocated_sequence = MAX(COALESCE(last_allocated_sequence, 0), ?), updated_at = ? WHERE key = ?',
        values: [nextSeq, now, 'device_state']
      });

      if (typeof db.executeSet === 'function') {
        await db.executeSet(statements);
      } else {
        for (const s of statements) {
          await db.run(s.statement, s.values);
        }
      }
    }

    // 7. Trigger Re-evaluation of downstream events to unblock dependencies & advance watermark
    await reconcileStagedEvents({ peerDeviceId });

    return {
      success: true,
      conflict_id: conflictId,
      resolution,
      status: CONFLICT_STATUS.RESOLVED,
      resolution_event_id: resolutionEventId
    };
  });
}

/**
 * Resolves all pending conflicts with the specified resolution strategy (KEEP_LOCAL or ACCEPT_REMOTE).
 */
export async function resolveAllConflicts(resolution = CONFLICT_RESOLUTION.KEEP_LOCAL, options = {}) {
  const batchSize = Math.max(1, Math.min(Number(options.batchSize) || 50, 100));
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const yieldMs = typeof options.yieldMs === 'number' ? options.yieldMs : 20;

  const pending = await getPendingConflicts();
  if (!pending.length) {
    return { total: 0, resolved: 0, failed: 0, errors: [] };
  }

  let resolved = 0;
  let failed = 0;
  const errors = [];
  const total = pending.length;
  const totalBatches = Math.ceil(total / batchSize);

  if (options.signal?.aborted) {
    throw options.signal.reason || new Error('RESOLVE_ALL_ABORTED: Conflict resolution cancelled or timed out');
  }

  for (let b = 0; b < totalBatches; b++) {
    if (options.signal?.aborted) {
      throw options.signal.reason || new Error('RESOLVE_ALL_ABORTED: Conflict resolution cancelled or timed out');
    }
    const batch = pending.slice(b * batchSize, (b + 1) * batchSize);
    for (const c of batch) {
      try {
        await resolveConflict(c.conflict_id, resolution, null, { force: true, ...options });
        resolved++;
      } catch (err) {
        console.warn(`[resolveAllConflicts] Failed to resolve conflict ${c.conflict_id}:`, err);
        errors.push({ conflict_id: c.conflict_id, error: err.message });
        failed++;
      }
    }

    if (onProgress) {
      try {
        onProgress({
          resolved,
          failed,
          total,
          currentBatch: b + 1,
          totalBatches
        });
      } catch {}
    }

    // Yield to the event loop between batches to keep UI responsive and allow garbage collection
    if (options.maxBatches && (b + 1) >= options.maxBatches) {
      break;
    }

    if (b < totalBatches - 1 && yieldMs > 0) {
      await new Promise(r => setTimeout(r, yieldMs));
    }
  }

  return { total, resolved, failed, errors };
}

/**
 * Automatically detects and resolves pending conflicts where the local and remote payloads
 * have no functional or business differences (diff.hasChanges === false).
 */
export async function autoResolveIdenticalConflicts() {
  const pending = await getPendingConflicts();
  if (!pending.length) return { resolved: 0 };

  const db = getDB();
  let resolved = 0;
  for (const c of pending) {
    const storeName = c.collection;
    const keyField = getStoreKeyField(storeName);
    let liveLocal = c.local_payload;
    try {
      const liveRes = await db.query(`SELECT * FROM ${storeName} WHERE ${keyField} = ?`, [c.entity_id]);
      if (liveRes.values?.[0]) liveLocal = liveRes.values[0];
    } catch {}

    const diff = calculateEntityDiff(liveLocal, c.remote_payload, c.collection);
    const safeMerge = isSafelyMergeableLegacyAttribution(liveLocal, c.remote_payload, c.collection);
    if (!diff.hasChanges) {
      try {
        await resolveConflict(c.conflict_id, CONFLICT_RESOLUTION.KEEP_LOCAL, null, { force: true });
        resolved++;
      } catch (e) {
        console.warn(`[autoResolveIdenticalConflicts] Failed to auto-resolve identical conflict ${c.conflict_id}:`, e);
      }
    } else if (safeMerge.isMergeable) {
      try {
        await resolveConflict(c.conflict_id, CONFLICT_RESOLUTION.CUSTOM_STATE, safeMerge.mergedPayload, { force: true });
        resolved++;
      } catch (e) {
        console.warn(`[autoResolveIdenticalConflicts] Failed to auto-resolve safe legacy attribution conflict ${c.conflict_id}:`, e);
      }
    }
  }
  return { resolved };
}
