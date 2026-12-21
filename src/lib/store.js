// Durable state layer over chrome.storage.local.
//
// The MV3 service worker is ephemeral, so every piece of state the engine needs
// to survive a restart lives here: config, per-folder policy overrides, the
// bidirectional pair map, tombstones, suppressions, collection-path cache,
// Edge folder→collection map (for in-place folder renames), the job queue,
// and status/log. Opt-in long-term activity history lives in
// IndexedDB via log-archive.js (keepLongTermLog), not chrome.storage.local.
//
// Pair, suppress, log, and status mutations share withLock with the queue so
// concurrent drain / live-capture / reconcile cannot clobber each other's RMW
// updates. The lock is in-process only (one service worker); getConfig does
// not write, so an Options save cannot race a heal. Pairs are v2 records keyed
// by raindrop id (see the pairs section); legacy DEDUP / v1 maps convert once.
// Confirmed deletes/offloads use clearPairWithTombstone (tombstone + forget pair).

import {
  KEY,
  DEFAULT_CONFIG,
  DEFAULT_RECONCILE_INTERVAL_MINUTES,
  MIN_RECONCILE_INTERVAL_MINUTES,
  MAX_RECONCILE_INTERVAL_MINUTES,
  LOG_LIMIT,
  LOG_ATS_LIMIT,
  SUPPRESS_MS,
  POLICY,
  SYNC_MODE,
  STORAGE_QUOTA_FALLBACK_BYTES,
  DELETE_BREAKER_WINDOW_MS,
  EDGE_REMOVED_TTL_MS,
} from "./constants.js";
import { withLock } from "./mutex.js";
import { appendArchiveEntry } from "./log-archive.js";
import { primaryUrlKey } from "./url-match.js";

async function read(key, fallback) {
  const got = await chrome.storage.local.get(key);
  return key in got ? got[key] : fallback;
}

/**
 * Persist a key. On failure, record lastError (when possible) and rethrow so
 * callers can defer/retry — the SW itself is not crashed by an unhandled throw
 * when callers catch.
 */
async function write(key, value) {
  try {
    await chrome.storage.local.set({ [key]: value });
  } catch (err) {
    await noteStorageWriteFailure(key, err);
    throw err;
  }
}

/**
 * Persist several keys in one chrome.storage.local.set (atomic for that batch).
 * Used when moving a job from QUEUE → DEAD_LETTER so a mid-flight quota failure
 * cannot drop the job from both lists.
 * @param {Record<string, unknown>} obj
 */
async function writeMany(obj) {
  const keys = Object.keys(obj);
  try {
    await chrome.storage.local.set(obj);
  } catch (err) {
    await noteStorageWriteFailure(keys.join(","), err);
    throw err;
  }
}

/** Present, non-empty id (bookmark / folder ids are strings; "" is unset). */
function hasId(id) {
  return id != null && id !== "";
}

/** True when a pair record is bound to bookmark id `bid` (string). */
function isBoundTo(rec, bid) {
  return rec?.bookmarkId != null && String(rec.bookmarkId) === bid;
}

/** Rolling delete-breaker window has lapsed (or never started). */
function breakerWindowExpired(startAt, now) {
  return startAt == null || now - startAt >= DELETE_BREAKER_WINDOW_MS;
}

/**
 * Locked read-modify-write of one key. `fn` mutates `value` in place (or
 * returns a replacement object); returning `false` skips the write. Every
 * writer of a map-valued key goes through this so drain and reconcile cannot
 * interleave get→set and drop each other's update.
 * @template T
 * @param {string} key
 * @param {T} fallback
 * @param {(value: T) => T | false | void} fn
 */
async function mutateKey(key, fallback, fn) {
  return withLock(async () => {
    const value = await read(key, fallback);
    const out = fn(value);
    if (out === false) return;
    await write(key, out && typeof out === "object" ? out : value);
  });
}

/**
 * Locked shallow patch of an object-valued key read through `get` (which
 * applies defaults). Resolves to the merged value.
 */
async function patchKey(key, get, patch, normalize = (v) => v) {
  return withLock(async () => {
    const next = normalize({ ...(await get()), ...patch });
    await write(key, next);
    return next;
  });
}

/** Whole-key replace, serialized with mutateKey writers of the same key. */
async function replaceKey(key, value) {
  return withLock(() => write(key, value));
}

async function noteStorageWriteFailure(keyLabel, err) {
  const message = `Storage write failed (${keyLabel}): ${err?.message || err}`;
  console.error("[ers]", message, err);
  if (keyLabel === KEY.STATUS || String(keyLabel).split(",").includes(KEY.STATUS)) {
    return;
  }
  try {
    const status = await read(KEY.STATUS, {});
    await chrome.storage.local.set({
      [KEY.STATUS]: { ...status, lastError: message },
    });
  } catch (statusErr) {
    console.error("[ers] could not record storage failure in status:", statusErr);
  }
}

/**
 * Approximate chrome.storage.local usage for Status UI.
 * @returns {Promise<{ bytesInUse: number, quotaBytes: number }>}
 */
export async function getStorageUsage() {
  let bytesInUse = 0;
  try {
    if (typeof chrome.storage.local.getBytesInUse === "function") {
      bytesInUse = await chrome.storage.local.getBytesInUse(null);
    }
  } catch (err) {
    console.error("[ers] getBytesInUse failed:", err);
  }
  const quotaBytes =
    typeof chrome.storage.local.QUOTA_BYTES === "number"
      ? chrome.storage.local.QUOTA_BYTES
      : STORAGE_QUOTA_FALLBACK_BYTES;
  return { bytesInUse, quotaBytes };
}

/* ---- config ---- */
// getConfig merges DEFAULT_CONFIG so new fields (e.g. raindropFolderMode) appear
// on older installs without a dedicated migration. It does not write.
// Bidirectional always keeps both sides globally in the returned object; the
// stored coercion is persisted by healStoredConfig (service-worker start) and
// by setConfig, never by a read.

/**
 * Clamp quiet-time reconcile interval to [1, 60] minutes; invalid → default 1.
 * @param {unknown} value
 * @returns {number}
 */
export function clampReconcileIntervalMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_RECONCILE_INTERVAL_MINUTES;
  return Math.min(
    MAX_RECONCILE_INTERVAL_MINUTES,
    Math.max(MIN_RECONCILE_INTERVAL_MINUTES, Math.round(n))
  );
}

/** Force keep-both when bidirectional; folder Offload overrides still work. */
export function normalizeConfig(config) {
  const next = { ...config };
  if (next.syncMode === SYNC_MODE.BIDIRECTIONAL && next.defaultPolicy !== POLICY.SYNC_KEEP) {
    next.defaultPolicy = POLICY.SYNC_KEEP;
  }
  if (!next.raindropFolderAllowlist || typeof next.raindropFolderAllowlist !== "object") {
    next.raindropFolderAllowlist = {};
  }
  next.keepLongTermLog = !!next.keepLongTermLog;
  next.reconcileIntervalMinutes = clampReconcileIntervalMinutes(next.reconcileIntervalMinutes);
  return next;
}

export async function getConfig() {
  const stored = await read(KEY.CONFIG, {});
  return normalizeConfig({ ...DEFAULT_CONFIG, ...stored });
}

/**
 * Persist bidirectional keep-both if storage still has a stale global offload.
 * Call from service-worker startup, not from getConfig — a read that writes
 * can race an Options token save (different JS world, same storage key).
 * @returns {Promise<object>} normalized config
 */
export async function healStoredConfig() {
  const stored = await read(KEY.CONFIG, {});
  const config = normalizeConfig({ ...DEFAULT_CONFIG, ...stored });
  if (
    stored.syncMode === SYNC_MODE.BIDIRECTIONAL &&
    stored.defaultPolicy &&
    stored.defaultPolicy !== POLICY.SYNC_KEEP
  ) {
    await write(KEY.CONFIG, config);
  }
  return config;
}

export async function setConfig(patch) {
  const tokenChanged = "token" in (patch || {}) && patch.token !== (await getConfig()).token;
  const next = await patchKey(KEY.CONFIG, getConfig, patch, normalizeConfig);
  if (tokenChanged) await clearAuthHalt();
  return next;
}

/**
 * A new token voids an auth halt: clear it now instead of waiting for a drain
 * that processes jobs (an empty queue never would, and the toolbar badge would
 * stay red). A tripped breaker keeps its halt until Allow or Discard.
 */
async function clearAuthHalt() {
  return withLock(async () => {
    const status = await getStatus();
    if (!status.deletionsHalted || status.deleteBreakerTripped) return;
    await setStatusUnlocked({ deletionsHalted: false, lastError: null });
  });
}

/** Raindrop-only collection allowlist (drafted with folder policies in Options). */
export async function getRaindropFolderAllowlist() {
  const config = await getConfig();
  return { ...(config.raindropFolderAllowlist || {}) };
}

export async function setRaindropFolderAllowlist(allowlist) {
  return setConfig({ raindropFolderAllowlist: allowlist ?? {} });
}

/* ---- per-folder policy overrides (keyed by bookmark folder id) ---- */

export async function getOverrides() {
  return read(KEY.OVERRIDES, {});
}

/** Replace the entire overrides map in one write (options Save). */
export async function setOverrides(overrides) {
  await replaceKey(KEY.OVERRIDES, overrides ?? {});
}

export async function setOverride(folderId, policy, path) {
  await mutateKey(KEY.OVERRIDES, {}, (overrides) => {
    overrides[folderId] = { policy, path };
  });
}

export async function clearOverride(folderId) {
  await mutateKey(KEY.OVERRIDES, {}, (overrides) => {
    delete overrides[folderId];
  });
}

/* ---- bidirectional pairs: records keyed by raindrop id ---- */
//
// PAIRS v2 persists one record per raindrop id. Raindrop id is the key because
// it is stable while the raindrop lives; the Edge bookmark id is a cached
// field that Chromium may reassign at any time (AGENTS.md). byBookmark /
// byRaindrop / byUrlKey are rebuilt from the records on every load and are
// never written. A legacy v1 map ({ byBookmark, byRaindrop }) is converted to
// minimal records on first load, backed up under PAIRS_V1_BACKUP, and flagged
// migrationPartial until pair-migration.js fills URLs from the tree and the
// presence snapshot.

/**
 * @typedef {{
 *   raindropId: string,
 *   bookmarkId: string|null,
 *   urlKey: string|null,
 *   url: string|null,
 *   collectionId: string|null,
 *   edgeParentId: string|null,
 *   edgePathAtSync: string[]|null,
 *   title: string|null,
 *   dateAdded: number|null,
 *   lastSeenEdgeAt: number|null,
 *   lastSeenRaindropAt: number|null,
 * }} PairRecord
 *
 * `dateAdded` is the paired bookmark's chrome.bookmarks dateAdded. Unlike the
 * id it survives a renumber and cannot be edited, so a node whose dateAdded
 * differs is a different bookmark (pair-rebind isPairBookmarkLive).
 *
 * @typedef {{ v: 2, records: Record<string, PairRecord>, migrationPartial?: boolean, migrationLogged?: boolean }} StoredPairs
 *
 * @typedef {{
 *   v: 2,
 *   records: Record<string, PairRecord>,
 *   byBookmark: Record<string, string>,
 *   byRaindrop: Record<string, string>,
 *   byUrlKey: Record<string, string[]>,
 *   migrationPartial: boolean,
 * }} PairsView
 */

/** Primary URL key stored on a record; defined beside urlMatchKeys. */
export { primaryUrlKey };

/**
 * Build a record. Missing fields stay null; `url` also sets `urlKey`.
 * @param {string} raindropId
 * @param {Partial<PairRecord>} fields
 * @returns {PairRecord}
 */
export function makePairRecord(raindropId, fields = {}) {
  const url = fields.url ?? null;
  return {
    raindropId: String(raindropId),
    bookmarkId: fields.bookmarkId != null ? String(fields.bookmarkId) : null,
    urlKey: fields.urlKey ?? primaryUrlKey(url),
    url,
    collectionId: fields.collectionId != null ? String(fields.collectionId) : null,
    edgeParentId: fields.edgeParentId != null ? String(fields.edgeParentId) : null,
    edgePathAtSync: Array.isArray(fields.edgePathAtSync) ? [...fields.edgePathAtSync] : null,
    title: fields.title ?? null,
    dateAdded: typeof fields.dateAdded === "number" ? fields.dateAdded : null,
    lastSeenEdgeAt: fields.lastSeenEdgeAt ?? null,
    lastSeenRaindropAt: fields.lastSeenRaindropAt ?? null,
  };
}

/**
 * Derived indexes over stored records. Pure; used on every load.
 * @param {StoredPairs|null|undefined} stored
 * @returns {PairsView}
 */
export function pairsView(stored) {
  const records = stored?.records || {};
  const byBookmark = {};
  const byRaindrop = {};
  const byUrlKey = {};
  for (const [rid, rec] of Object.entries(records)) {
    const bid = rec?.bookmarkId != null ? String(rec.bookmarkId) : null;
    if (bid != null) {
      byBookmark[bid] = rid;
      byRaindrop[rid] = bid;
    }
    if (rec?.urlKey) (byUrlKey[rec.urlKey] ||= []).push(rid);
  }
  return {
    v: 2,
    records,
    byBookmark,
    byRaindrop,
    byUrlKey,
    migrationPartial: !!stored?.migrationPartial,
  };
}

/** True for the legacy two-map shape. */
export function isLegacyPairs(stored) {
  return !!stored && stored.v !== 2 && !!stored.byBookmark && !!stored.byRaindrop;
}

/**
 * Minimal v2 records from a v1 map: ids only, no URL. Later forward links to
 * the same raindrop id win (matches v1 recordSynced overwrite order).
 * @param {{ byBookmark?: Record<string, string> }} v1
 * @returns {Record<string, PairRecord>}
 */
export function recordsFromLegacy(v1) {
  const records = {};
  for (const [bid, rid] of Object.entries(v1?.byBookmark || {})) {
    if (rid == null || bid == null) continue;
    records[String(rid)] = makePairRecord(rid, { bookmarkId: bid });
  }
  return records;
}

/**
 * Load stored v2 pairs, converting legacy DEDUP / v1 once. Caller holds withLock.
 * @returns {Promise<StoredPairs>}
 */
async function loadStoredPairsUnlocked() {
  const existing = await read(KEY.PAIRS, null);
  if (existing?.v === 2 && existing.records) return existing;

  let legacy = isLegacyPairs(existing) ? existing : null;
  if (!legacy) {
    const dedup = await read(KEY.DEDUP, {});
    legacy = { byBookmark: {}, byRaindrop: {} };
    for (const [bookmarkId, raindropId] of Object.entries(dedup)) {
      if (raindropId == null) continue;
      legacy.byBookmark[bookmarkId] = String(raindropId);
      legacy.byRaindrop[String(raindropId)] = bookmarkId;
    }
  }
  const records = recordsFromLegacy(legacy);
  /** @type {StoredPairs} */
  const stored = { v: 2, records, migrationPartial: Object.keys(records).length > 0 };
  if (stored.migrationPartial) {
    await writeMany({ [KEY.PAIRS_V1_BACKUP]: legacy, [KEY.PAIRS]: stored });
  } else {
    await write(KEY.PAIRS, stored);
  }
  return stored;
}

/**
 * Read-modify-write the stored records under the pair lock.
 * @template T
 * @param {(records: Record<string, PairRecord>, stored: StoredPairs) => T} fn
 * @returns {Promise<T>}
 */
async function mutatePairs(fn) {
  return withLock(async () => {
    const stored = await loadStoredPairsUnlocked();
    const result = fn(stored.records, stored);
    await write(KEY.PAIRS, stored);
    return result;
  });
}

/**
 * Convert a legacy map to v2 records (id-only, migrationPartial) and drop
 * reconcile keys the confirm-GET engine used. URLs are filled by
 * pair-migration.js once the tree and a presence snapshot are available.
 * @returns {Promise<PairsView>}
 */
export async function ensurePairsMigrated() {
  const view = await getPairs();
  await dropLegacyReconcileState();
  return view;
}

/** @returns {Promise<PairsView>} */
export async function getPairs() {
  return withLock(async () => pairsView(await loadStoredPairsUnlocked()));
}

/** Stored shape (records + flags) without derived indexes. */
export async function getStoredPairs() {
  return withLock(() => loadStoredPairsUnlocked());
}

export async function hasSynced(bookmarkId) {
  const pairs = await getPairs();
  return Object.prototype.hasOwnProperty.call(pairs.byBookmark, String(bookmarkId));
}

export async function getRaindropId(bookmarkId) {
  const pairs = await getPairs();
  return pairs.byBookmark[String(bookmarkId)] ?? null;
}

export async function getBookmarkIdForRaindrop(raindropId) {
  const pairs = await getPairs();
  return pairs.byRaindrop[String(raindropId)] ?? null;
}

/** @returns {Promise<PairRecord|null>} */
export async function getPairRecord(raindropId) {
  const pairs = await getPairs();
  return pairs.records[String(raindropId)] ?? null;
}

/**
 * Record (or refresh) a pair. `meta` carries what the caller knows at sync
 * time: url, title, collectionId, edgeParentId, edgePathAtSync. Fields not
 * passed keep their previous value. Any other record bound to this bookmark
 * id is dropped (one forward link per bookmark).
 * @param {string} bookmarkId
 * @param {string|number} raindropId
 * @param {Partial<PairRecord>} [meta]
 */
export async function recordSynced(bookmarkId, raindropId, meta = {}) {
  const bid = String(bookmarkId);
  const rid = String(raindropId);
  const now = Date.now();
  return mutatePairs((records) => {
    for (const [r, rec] of Object.entries(records)) {
      if (r !== rid && isBoundTo(rec, bid)) {
        delete records[r];
      }
    }
    const prev = records[rid] || {};
    const pick = (key) => (meta[key] !== undefined ? meta[key] : (prev[key] ?? null));
    records[rid] = makePairRecord(rid, {
      bookmarkId: bid,
      url: pick("url"),
      title: pick("title"),
      collectionId: pick("collectionId"),
      edgeParentId: pick("edgeParentId"),
      edgePathAtSync: pick("edgePathAtSync"),
      dateAdded: pick("dateAdded"),
      lastSeenEdgeAt: now,
      lastSeenRaindropAt: now,
    });
  });
}

export async function forgetSynced(bookmarkId) {
  const bid = String(bookmarkId);
  return mutatePairs((records) => {
    for (const [r, rec] of Object.entries(records)) {
      if (isBoundTo(rec, bid)) delete records[r];
    }
  });
}

/**
 * Rewrite the whole pair map atomically (Repair pairs apply). `fn` receives
 * the current `byBookmark` read under the pair lock and returns the next one,
 * so a pair recorded by drain between a dry-run and apply is seen, not
 * clobbered. Records keep their metadata when the (bookmark, raindrop) pair
 * survives; `seed` supplies metadata for new pairs (e.g. rebound records).
 * @template T
 * @param {(current: Record<string, string>) => { byBookmark: Record<string, string>, result: T, seed?: Record<string, Partial<PairRecord>> }} fn
 * @returns {Promise<T>}
 */
export async function rewritePairs(fn) {
  return mutatePairs((records, stored) => {
    const view = pairsView(stored);
    const { byBookmark, result, seed } = fn({ ...view.byBookmark });
    const next = {};
    for (const [bid, rid] of Object.entries(byBookmark || {})) {
      if (rid == null || bid == null) continue;
      const r = String(rid);
      const same = records[r] && String(records[r].bookmarkId) === String(bid);
      const base = same ? records[r] : (seed?.[r] ?? records[r] ?? {});
      next[r] = makePairRecord(r, { ...base, bookmarkId: String(bid) });
    }
    stored.records = next;
    return result;
  });
}

export async function forgetPairByRaindrop(raindropId) {
  const rid = String(raindropId);
  return mutatePairs((records) => {
    const bookmarkId = records[rid]?.bookmarkId ?? null;
    delete records[rid];
    return bookmarkId;
  });
}

/**
 * @typedef {(
 *   { type: "edge", raindropId: string, fromBookmarkId: string|null, record: PairRecord } |
 *   { type: "raindrop", fromRaindropId: string, toRaindropId: string, record: PairRecord, replacesBookmarkId?: string|null } |
 *   { type: "fill", raindropId: string, bookmarkId: string|null, record: PairRecord } |
 *   { type: "drop", raindropId: string, bookmarkId: string|null }
 * )} PairChange
 */

/**
 * Raindrop ids whose edge change in `changes` will move them off their current
 * bookmark. A renumber can swap or chain ids between pairs, so a target still
 * held by one of these is free. Kept only while every move in the set lands:
 * a move whose target is held by a record that stays put (or that another move
 * also targets) is dropped, until nothing changes.
 * @param {Record<string, PairRecord>} records
 * @param {PairChange[]} changes
 * @param {(bid: string) => PairRecord|undefined} boundTo
 * @returns {Set<string>}
 */
function edgeMovesAway(records, changes, boundTo) {
  const moves = new Map();
  const targeted = new Map();
  for (const c of changes) {
    if (c.type !== "edge" || c.record.bookmarkId == null) continue;
    const cur = records[c.raindropId];
    const to = String(c.record.bookmarkId);
    if (
      !cur ||
      String(cur.bookmarkId) !== String(c.fromBookmarkId) ||
      to === String(cur.bookmarkId)
    )
      continue;
    moves.set(c.raindropId, to);
    targeted.set(to, (targeted.get(to) || 0) + 1);
  }
  for (const [rid, to] of moves) if (targeted.get(to) > 1) moves.delete(rid);
  for (let changed = true; changed;) {
    changed = false;
    for (const [rid, to] of moves) {
      const holder = boundTo(to);
      if (holder && holder.raindropId !== rid && !moves.has(holder.raindropId)) {
        moves.delete(rid);
        changed = true;
      }
    }
  }
  return new Set(moves.keys());
}

/**
 * Apply rebind / fill / drop changes computed outside the lock (rebind pass,
 * survival checks). Each change applies only if the stored record still has
 * the ids the change was computed from, so a concurrent upload or delete wins.
 * @param {PairChange[]} changes
 * @returns {Promise<PairChange[]>} the changes that applied
 */
export async function applyPairChanges(changes) {
  if (!changes?.length) return [];
  return mutatePairs((records) => {
    const applied = [];
    const boundTo = (bid) => Object.values(records).find((r) => isBoundTo(r, bid));
    const vacating = edgeMovesAway(records, changes, boundTo);
    for (const c of changes) {
      if (c.type === "edge" || c.type === "fill") {
        const cur = records[c.raindropId];
        const from = c.type === "edge" ? c.fromBookmarkId : c.bookmarkId;
        if (!cur || String(cur.bookmarkId) !== String(from)) continue;
        const newBid = c.record.bookmarkId != null ? String(c.record.bookmarkId) : null;
        const other = newBid != null ? boundTo(newBid) : null;
        if (other && other.raindropId !== c.raindropId && !vacating.has(other.raindropId)) continue;
        records[c.raindropId] = makePairRecord(c.raindropId, c.record);
        vacating.delete(c.raindropId);
        applied.push(c);
      } else if (c.type === "raindrop") {
        const cur = records[c.fromRaindropId];
        if (!cur) continue;
        // The survivor may carry a record only when the plan saw it bound to
        // the (dead) bookmark it replaces.
        const occupant = records[c.toRaindropId];
        if (occupant && String(occupant.bookmarkId) !== String(c.replacesBookmarkId ?? ""))
          continue;
        if (String(cur.bookmarkId) !== String(c.record.bookmarkId)) continue;
        delete records[c.fromRaindropId];
        records[c.toRaindropId] = makePairRecord(c.toRaindropId, c.record);
        applied.push(c);
      } else if (c.type === "drop") {
        const cur = records[c.raindropId];
        if (!cur || String(cur.bookmarkId) !== String(c.bookmarkId)) continue;
        delete records[c.raindropId];
        applied.push(c);
      }
    }
    return applied;
  });
}

/**
 * Replace records wholesale under the lock (pair migration, Match existing batch).
 * `fn` receives the current stored pairs and returns the next records plus flags.
 * Return `write: false` to skip persisting when nothing changed.
 * @template T
 * @param {(stored: StoredPairs) => { records?: Record<string, PairRecord>, migrationPartial?: boolean, migrationLogged?: boolean, write?: boolean, result: T }} fn
 * @returns {Promise<T>}
 */
export async function rewritePairRecords(fn) {
  return withLock(async () => {
    const stored = await loadStoredPairsUnlocked();
    const out = fn(stored);
    if (out.write !== false) {
      stored.records = out.records;
      if (out.migrationPartial !== undefined) stored.migrationPartial = !!out.migrationPartial;
      if (out.migrationLogged !== undefined) stored.migrationLogged = !!out.migrationLogged;
      await write(KEY.PAIRS, stored);
    }
    return out.result;
  });
}

/** Drop the v1 backup once a completed reconcile finish proves v2 works. */
export async function dropPairsV1Backup() {
  const got = await chrome.storage.local.get(KEY.PAIRS_V1_BACKUP);
  if (!(KEY.PAIRS_V1_BACKUP in got)) return false;
  await chrome.storage.local.remove(KEY.PAIRS_V1_BACKUP);
  return true;
}

/* ---- Edge→Raindrop delete ledger (evidence from onRemoved payloads) ---- */

/**
 * @typedef {{ urlKey: string|null, url: string, title?: string, dateAdded?: number|null, at: number, bookmarkId: string, raindropId: string }} EdgeRemovedEntry
 */

/** @returns {Promise<Record<string, EdgeRemovedEntry>>} keyed by removed bookmark id */
export async function getEdgeRemoved() {
  return read(KEY.EDGE_REMOVED, {});
}

/**
 * Record removals seen in onRemoved payloads and prune entries past the TTL.
 * @param {EdgeRemovedEntry[]} entries
 */
export async function addEdgeRemoved(entries, now = Date.now()) {
  await mutateKey(KEY.EDGE_REMOVED, {}, (ledger) => {
    pruneLedger(ledger, now);
    for (const e of entries) ledger[String(e.bookmarkId)] = { ...e, at: e.at ?? now };
  });
}

export async function removeEdgeRemoved(bookmarkId) {
  await mutateKey(KEY.EDGE_REMOVED, {}, (ledger) => {
    if (!(String(bookmarkId) in ledger)) return false;
    delete ledger[String(bookmarkId)];
  });
}

/** Drop ledger entries older than EDGE_REMOVED_TTL_MS. */
export async function pruneEdgeRemoved(now = Date.now()) {
  await mutateKey(KEY.EDGE_REMOVED, {}, (ledger) => pruneLedger(ledger, now) && ledger);
}

function pruneLedger(ledger, now) {
  let changed = false;
  for (const [k, e] of Object.entries(ledger)) {
    if (!e?.at || now - e.at > EDGE_REMOVED_TTL_MS) {
      delete ledger[k];
      changed = true;
    }
  }
  return changed;
}

/* ---- pair health (last computed; Options → Status) ---- */

export async function getPairHealth() {
  return read(KEY.PAIR_HEALTH, null);
}

export async function setPairHealth(health) {
  await write(KEY.PAIR_HEALTH, health);
}

/* ---- tombstones (block recreate after user delete) ---- */

export async function getTombstones() {
  return read(KEY.TOMBSTONES, {});
}

export async function hasTombstone(raindropId) {
  const stones = await getTombstones();
  return Object.prototype.hasOwnProperty.call(stones, String(raindropId));
}

export async function addTombstone(raindropId, reason) {
  await mutateKey(KEY.TOMBSTONES, {}, (stones) => {
    stones[String(raindropId)] = { at: Date.now(), reason: reason || "delete" };
  });
}

/**
 * Confirmed delete / offload: tombstone then drop the pair so pull cannot
 * recreate and the bookmarkId mapping cannot go stale.
 * @returns {Promise<string|null>} prior bookmark id, if any
 */
export async function clearPairWithTombstone(raindropId, reason) {
  await addTombstone(raindropId, reason);
  return forgetPairByRaindrop(raindropId);
}

export async function clearTombstone(raindropId) {
  await mutateKey(KEY.TOMBSTONES, {}, (stones) => {
    delete stones[String(raindropId)];
  });
}

/** Drop tombstones for raindrop ids confirmed absent after a reconcile pass. */
export async function pruneTombstones(absentRaindropIds) {
  await mutateKey(KEY.TOMBSTONES, {}, (stones) => {
    let changed = false;
    for (const id of absentRaindropIds) {
      const key = String(id);
      if (stones[key]) {
        delete stones[key];
        changed = true;
      }
    }
    return changed && stones;
  });
}

/* ---- suppressions for extension-authored create/remove ---- */

/**
 * URL of one in-flight pull-create. The bookmark id does not exist until
 * chrome.bookmarks.create returns, and onCreated can fire first. Matching this
 * URL claims that one event, then clears, so a second bookmark of the same
 * URL is not treated as an echo. Durable suppression (below) is by bookmark id.
 */
let pendingExtensionCreateUrl = null;
/** Bookmark ids this worker already knows it created. */
const extensionCreatedIds = new Set();

/** Arm the one-shot URL match immediately before an extension bookmark create. */
export function expectExtensionCreate(url) {
  pendingExtensionCreateUrl = url || null;
}

/** Record the id once create() resolves, and drop the one-shot URL match. */
export function noteExtensionCreate(bookmarkId) {
  if (bookmarkId != null && bookmarkId !== "") extensionCreatedIds.add(String(bookmarkId));
  pendingExtensionCreateUrl = null;
}

/**
 * Drop the in-memory id after the durable bookmark-id suppression is stored.
 * onCreated that has not run yet still matches storage. Leaving the id here
 * would suppress a later bookmark if the browser reused the id (tests do).
 */
export function releaseExtensionCreate(bookmarkId) {
  if (bookmarkId != null && bookmarkId !== "") extensionCreatedIds.delete(String(bookmarkId));
}

/** Drop the one-shot match if create() failed before an id existed. */
export function abortExtensionCreate() {
  pendingExtensionCreateUrl = null;
}

/**
 * True when this onCreated is the extension's pull-create.
 * Checks the known id first, then at most one pending URL.
 * @param {string} bookmarkId
 * @param {string} [url]
 */
export function claimExtensionCreate(bookmarkId, url) {
  const id = bookmarkId != null ? String(bookmarkId) : "";
  if (id && extensionCreatedIds.delete(id)) return true;
  if (pendingExtensionCreateUrl && url && url === pendingExtensionCreateUrl) {
    pendingExtensionCreateUrl = null;
    return true;
  }
  return false;
}

async function getSuppress() {
  const raw = await read(KEY.SUPPRESS, { removes: {}, creates: {}, changes: {} });
  return {
    removes: raw.removes || {},
    creates: raw.creates || {},
    changes: raw.changes || {},
  };
}

async function writeSuppress(suppress) {
  await write(KEY.SUPPRESS, suppress);
}

function sweepExpired(map, now) {
  for (const [k, expiresAt] of Object.entries(map)) {
    if (expiresAt <= now) delete map[k];
  }
}

/** Record a suppression expiry under `bucket` (`removes` | `creates` | `changes`). */
async function suppressKey(bucket, key) {
  return withLock(async () => {
    const suppress = await getSuppress();
    const now = Date.now();
    sweepExpired(suppress[bucket], now);
    suppress[bucket][key] = now + SUPPRESS_MS;
    await writeSuppress(suppress);
  });
}

/**
 * Consume a suppression under `bucket`. Returns true if it was still valid.
 * Always persists after sweep so expired entries are cleaned up.
 */
async function consumeKey(bucket, key) {
  return withLock(async () => {
    const suppress = await getSuppress();
    const now = Date.now();
    sweepExpired(suppress[bucket], now);
    const expiresAt = suppress[bucket][key];
    if (expiresAt == null) {
      await writeSuppress(suppress);
      return false;
    }
    delete suppress[bucket][key];
    await writeSuppress(suppress);
    return expiresAt > now;
  });
}

export async function suppressRemove(bookmarkId) {
  return suppressKey("removes", bookmarkId);
}

export async function consumeRemoveSuppression(bookmarkId) {
  return consumeKey("removes", bookmarkId);
}

/** Suppress onCreated for this bookmark id. Not the URL — a second copy of the same link must still sync. */
export async function suppressCreate(bookmarkId) {
  if (!hasId(bookmarkId)) return;
  return suppressKey("creates", String(bookmarkId));
}

export async function consumeCreateSuppression(bookmarkId) {
  if (!hasId(bookmarkId)) return false;
  return consumeKey("creates", String(bookmarkId));
}

/** Suppress onMoved/onChanged echo when reconcile applies a Raindrop→Edge update. */
export async function suppressChange(bookmarkId) {
  if (!hasId(bookmarkId)) return;
  return suppressKey("changes", String(bookmarkId));
}

/**
 * True while a change suppression window is active (does not consume).
 * onChanged and onMoved may both fire for one pull-update; both must stay quiet.
 */
export async function isChangeSuppressed(bookmarkId) {
  if (!hasId(bookmarkId)) return false;
  return withLock(async () => {
    const suppress = await getSuppress();
    const now = Date.now();
    sweepExpired(suppress.changes, now);
    const expiresAt = suppress.changes[String(bookmarkId)];
    await writeSuppress(suppress);
    return expiresAt != null && expiresAt > now;
  });
}

/* ---- reconcile progress ---- */

/** Reconcile-state keys the confirm-GET engine used; dropped on first load. */
const LEGACY_RECONCILE_KEYS = [
  "seenAcc",
  "unsettledConfirmCatchUp",
  "aliveConfirmOffset",
  "tombstonePruneOffset",
  "tombstoneConfirmOffset",
  "parkedAliveIds",
  "trashHygieneNextPage",
];

export async function getReconcileState() {
  return read(KEY.RECONCILE, {
    cursorPage: 0,
    running: false,
    lastRunAt: null,
    /** Epoch ms of the last completed finish. Quiet-time cooldown keys off this. */
    lastSettledAt: null,
    /**
     * Listing finished but a due presence refresh could not run (budget).
     * The next wake refreshes presence and finishes without re-listing.
     */
    presencePending: false,
    /** Presence-only wakes since the last listing (capped: PRESENCE_ONLY_MAX_TRIES). */
    presenceOnlyTries: 0,
    lastError: null,
    /**
     * Trash hygiene snapshot (bidirectional discovery debt for safe-to-empty).
     * Missing trashHygieneAt ⇒ Status unknown. See trash-hygiene.js.
     */
    trashHygieneAt: null,
    trashScanComplete: false,
    trashPairedPending: 0,
    /** Paired Trash ids still needing enroll, kept across partial Check Trash scans. */
    trashPendingIds: [],
    /** @type {"reconcile"|"check-trash"|null} */
    trashHygieneSource: null,
  });
}

export async function setReconcileState(patch) {
  return patchKey(KEY.RECONCILE, getReconcileState, patch);
}

/** Remove confirm-GET / catch-up / parking fields left by older versions. */
async function dropLegacyReconcileState() {
  const state = await read(KEY.RECONCILE, null);
  if (!state || !LEGACY_RECONCILE_KEYS.some((k) => k in state)) return;
  const next = { ...state };
  for (const k of LEGACY_RECONCILE_KEYS) delete next[k];
  await write(KEY.RECONCILE, next);
}

/* ---- collection-path cache: "Edge/Work/ProjectA" -> collectionId ---- */

export async function getCollectionCache() {
  return read(KEY.COLLECTION_CACHE, {});
}

/** Replace the entire path→collectionId cache (used by roots migration). */
export async function setCollectionCache(cache) {
  await replaceKey(KEY.COLLECTION_CACHE, cache && typeof cache === "object" ? cache : {});
}

export async function cacheCollection(path, collectionId) {
  await mutateKey(KEY.COLLECTION_CACHE, {}, (cache) => {
    cache[path] = collectionId;
  });
}

/** Drop one path→id entry after the live Raindrop index no longer has that id. */
export async function uncacheCollection(path) {
  await mutateKey(KEY.COLLECTION_CACHE, {}, (cache) => {
    if (!(path in cache)) return false;
    delete cache[path];
  });
}

export async function clearCollectionCache() {
  await replaceKey(KEY.COLLECTION_CACHE, {});
}

/**
 * After an in-place Raindrop collection rename, rewrite path→id cache keys
 * whose leaf (or ancestor prefix) used the old title for this collection id.
 * @param {string|number} collectionId
 * @param {string} newTitle
 */
export async function rewriteCollectionCacheForRename(collectionId, newTitle) {
  await mutateKey(KEY.COLLECTION_CACHE, {}, (cache) =>
    renameCachePaths(cache, String(collectionId), newTitle)
  );
}

/** @returns {Record<string, unknown> | false} rewritten cache, or false when untouched */
function renameCachePaths(cache, target, newTitle) {
  const oldPaths = Object.entries(cache)
    .filter(([, id]) => String(id) === target)
    .map(([path]) => path);
  if (!oldPaths.length) return false;

  const next = { ...cache };
  for (const oldPath of oldPaths) {
    const parts = oldPath.split("/");
    parts[parts.length - 1] = newTitle;
    const newPath = parts.join("/");
    if (newPath === oldPath) continue;
    for (const path of Object.keys(next)) {
      if (path === oldPath || path.startsWith(`${oldPath}/`)) {
        const rewritten = newPath + path.slice(oldPath.length);
        next[rewritten] = next[path];
        delete next[path];
      }
    }
  }
  return next;
}

/* ---- Edge folder id → Raindrop collection id (folder renames) ---- */
//
// Folder ids are as disposable as bookmark ids (AGENTS.md), so each entry
// also carries the folder's dateAdded and a rename in either direction checks
// it against the live node first. Legacy entries (a bare collection id) have
// no dateAdded; they are trusted until the next record along an upload or
// pull path fills it in, or until a reconcile finish confirms them by title
// (reconcile-finish.js).

/** @typedef {{ collectionId: string|number, dateAdded: number|null }} FolderCollectionEntry */

/** @returns {FolderCollectionEntry|null} */
function normalizeFolderCollection(raw) {
  if (raw == null) return null;
  if (typeof raw === "object") {
    if (raw.collectionId == null) return null;
    return {
      collectionId: raw.collectionId,
      dateAdded: typeof raw.dateAdded === "number" ? raw.dateAdded : null,
    };
  }
  return { collectionId: raw, dateAdded: null };
}

/**
 * True when `entry` may act on `node`: a dated entry only for the folder it
 * was recorded from; a legacy entry, or no node to compare, for any.
 * @param {FolderCollectionEntry|null|undefined} entry
 * @param {{ dateAdded?: number|null }|null|undefined} node
 */
export function folderCollectionMatches(entry, node) {
  if (!entry) return false;
  if (entry.dateAdded == null || typeof node?.dateAdded !== "number") return true;
  return entry.dateAdded === node.dateAdded;
}

/** @returns {Promise<Record<string, FolderCollectionEntry>>} */
export async function getFolderCollections() {
  const raw = await read(KEY.FOLDER_COLLECTIONS, {});
  const out = {};
  for (const [folderId, value] of Object.entries(raw)) {
    const entry = normalizeFolderCollection(value);
    if (entry) out[folderId] = entry;
  }
  return out;
}

/**
 * Collection id mapped to `folderId`, or null. With `node` (the live folder),
 * a dated entry recorded from a different folder reads as unmapped.
 * @param {string|number} folderId
 * @param {{ dateAdded?: number|null }|null} [node]
 */
export async function getFolderCollectionId(folderId, node = null) {
  if (!hasId(folderId)) return null;
  const entry = (await getFolderCollections())[String(folderId)];
  return folderCollectionMatches(entry, node) ? entry.collectionId : null;
}

/**
 * Record folder → collection. `dateAdded` is the folder's; when omitted it is
 * read from the live node so entries recorded along upload / pull paths
 * (which only know the id) still carry identity.
 * @param {string|number} folderId
 * @param {string|number} collectionId
 * @param {number|null} [dateAdded]
 */
export async function recordFolderCollection(folderId, collectionId, dateAdded) {
  if (!hasId(folderId) || collectionId == null) return;
  let when = typeof dateAdded === "number" ? dateAdded : null;
  if (dateAdded === undefined) {
    try {
      const [node] = await chrome.bookmarks.get(String(folderId));
      if (typeof node?.dateAdded === "number") when = node.dateAdded;
    } catch {
      // Folder gone or API unavailable: record without identity (legacy shape).
    }
  }
  await mutateKey(KEY.FOLDER_COLLECTIONS, {}, (map) => {
    map[String(folderId)] = { collectionId, dateAdded: when };
  });
}

export async function clearFolderCollection(folderId) {
  if (!hasId(folderId)) return;
  const key = String(folderId);
  await mutateKey(KEY.FOLDER_COLLECTIONS, {}, (map) => {
    if (!(key in map)) return false;
    delete map[key];
  });
}

/* ---- status + log (surfaced in the UI) ---- */

export async function getStatus() {
  return read(KEY.STATUS, {
    pending: 0,
    lastError: null,
    deletionsHalted: false,
    lastActivityAt: null,
    /** @type {number|null} epoch ms — last Import to Raindrop (backfill) run */
    lastPushAt: null,
    /** @type {number|null} epoch ms — skip Raindrop API work until then */
    rateLimitedUntil: null,
    /** @type {number|null} last observed X-RateLimit-Remaining */
    rateRemaining: null,
    /** @type {number|null} epoch ms — X-RateLimit-Reset */
    rateResetAt: null,
    /** @type {number|null} epoch ms when rateRemaining was last observed */
    rateObservedAt: null,
    /**
     * Last wake stopped for a self-cap (not Raindrop pause).
     * @type {null|"wake_cap"|"bootstrap"}
     */
    lastThrottle: null,
    /**
     * Why heartbeat skipped a Raindrop listing (busy=reentrancy / cooldown /
     * bulk_pause / rate_limited). Cleared when a non-skipped reconcile runs.
     * Not used for queue-contention deferral. null when idle/ok.
     * @type {null|"busy"|"cooldown"|"bulk_pause"|"rate_limited"}
     */
    reconcileSkipReason: null,
    /** @type {number|null} epoch ms when reconcileSkipReason was last set */
    reconcileSkipAt: null,
    /** @type {number|null} queue depth when skip was recorded */
    reconcileSkipPending: null,
    /** Delete circuit breaker: epoch ms when the rolling window started. */
    deleteWindowStartAt: null,
    /** Delete circuit breaker: executed deletes in the current window. */
    deleteWindowCount: 0,
    /** Delete circuit breaker: true while delete jobs are held (Allow / Discard). */
    deleteBreakerTripped: false,
    /** Delete circuit breaker: limit in force when it tripped (Status copy). */
    deleteBreakerLimit: null,
    /**
     * Delete circuit breaker: job ids the user released with Allow. They run
     * past the gate and do not count toward the next window.
     * @type {string[]}
     */
    allowedDeleteJobIds: [],
  });
}

/* ---- delete circuit breaker ---- */

/**
 * Rolling-window view of executed deletes. Expired windows read as empty.
 * @param {number} [now]
 * @returns {Promise<{ count: number, startAt: number|null, tripped: boolean, limit: number|null }>}
 */
export async function getDeleteBreaker(now = Date.now()) {
  const status = await getStatus();
  const startAt = status.deleteWindowStartAt;
  const expired = breakerWindowExpired(startAt, now);
  return {
    count: expired ? 0 : Number(status.deleteWindowCount) || 0,
    startAt: expired ? null : startAt,
    tripped: !!status.deleteBreakerTripped,
    limit: status.deleteBreakerLimit ?? null,
    allowedJobIds: new Set((status.allowedDeleteJobIds || []).map(String)),
  };
}

/** Drop one released job id once it has run (or left the queue). */
export async function consumeAllowedDeleteJob(jobId) {
  return withLock(async () => {
    const status = await getStatus();
    const ids = (status.allowedDeleteJobIds || []).map(String);
    const next = ids.filter((id) => id !== String(jobId));
    if (next.length !== ids.length) await setStatusUnlocked({ allowedDeleteJobIds: next });
  });
}

/** Count one executed delete (Edge or Raindrop side) in the rolling window. */
export async function noteDeleteExecuted(now = Date.now()) {
  return withLock(async () => {
    const status = await getStatus();
    const startAt = status.deleteWindowStartAt;
    const expired = breakerWindowExpired(startAt, now);
    await setStatusUnlocked({
      deleteWindowStartAt: expired ? now : startAt,
      deleteWindowCount: expired ? 1 : (Number(status.deleteWindowCount) || 0) + 1,
    });
  });
}

/**
 * Trip the breaker (idempotent). Returns true when this call newly tripped it
 * so the caller can log once.
 * @param {number} limit
 */
export async function tripDeleteBreaker(limit) {
  return withLock(async () => {
    const status = await getStatus();
    if (status.deleteBreakerTripped) return false;
    await setStatusUnlocked({
      deleteBreakerTripped: true,
      deleteBreakerLimit: limit,
      deletionsHalted: true,
      lastError: `Delete circuit breaker: ${limit} deletes reached in 24h. Queued deletes are held until you Allow or Discard them in Options → Status.`,
    });
    return true;
  });
}

/**
 * Clear the trip and start a fresh window.
 * Allow passes the currently queued delete job ids in `allowJobIds`: those jobs
 * all run on the next drain without counting toward the new window, so one
 * click releases every held delete. Discard / Repair pass nothing.
 * @param {{ allowJobIds?: Iterable<string> }} [opts]
 */
export async function resetDeleteBreaker({ allowJobIds } = {}) {
  return withLock(async () => {
    const status = await getStatus();
    const wasBreaker = !!status.deleteBreakerTripped;
    await setStatusUnlocked({
      deleteWindowStartAt: null,
      deleteWindowCount: 0,
      deleteBreakerTripped: false,
      deleteBreakerLimit: null,
      allowedDeleteJobIds: allowJobIds ? [...allowJobIds].map(String) : [],
      ...(wasBreaker ? { deletionsHalted: false, lastError: null } : {}),
    });
  });
}

/**
 * Record why heartbeat deferred Raindrop reconcile (Status surfaces this).
 * @param {"busy"|"cooldown"|"bulk_pause"|"rate_limited"} reason
 * @param {{ pending?: number }} [opts]
 */
export async function noteReconcileSkip(reason, { pending } = {}) {
  return setStatus({
    reconcileSkipReason: reason,
    reconcileSkipAt: Date.now(),
    reconcileSkipPending: pending != null ? Number(pending) || 0 : null,
  });
}

/** Clear heartbeat reconcile-skip after a listing actually runs. */
export async function clearReconcileSkip() {
  return setStatus({
    reconcileSkipReason: null,
    reconcileSkipAt: null,
    reconcileSkipPending: null,
  });
}

/**
 * Status copy when heartbeat deferred Raindrop listing.
 * @param {{ reconcileSkipReason?: string|null, reconcileSkipPending?: number|null }|null|undefined} status
 * @param {number} [pendingFallback]
 * @returns {string|null}
 */
export function formatReconcileSkipNotice(status, pendingFallback) {
  const reason = status?.reconcileSkipReason;
  if (!reason) return null;
  const n =
    status?.reconcileSkipPending != null
      ? status.reconcileSkipPending
      : pendingFallback != null
        ? pendingFallback
        : null;
  const pendingBit = n != null ? ` (${n} pending)` : "";
  switch (reason) {
    case "busy":
      return (
        `Raindrop check already running${pendingBit}. ` +
        `Wait for it to finish; queue depth alone does not defer listing.`
      );
    case "cooldown":
      return (
        `Raindrop check on quiet-time cooldown after a settled check` +
        (n != null ? ` (${n} pending in queue)` : "") +
        `. Wait for the interval, or use Pull now.`
      );
    case "bulk_pause":
      return (
        `Raindrop check paused while the bulk-queue prompt awaits Match or Continue drip` +
        pendingBit +
        `.`
      );
    case "rate_limited":
      return (
        `Raindrop check deferred for a Raindrop API rate-limit pause${pendingBit}. ` +
        `This is not a soft per-wake self-cap.`
      );
    default:
      return `Raindrop check deferred (${reason})${pendingBit}.`;
  }
}

async function setStatusUnlocked(patch) {
  const next = { ...(await getStatus()), ...patch };
  await write(KEY.STATUS, next);
  return next;
}

export async function setStatus(patch) {
  return withLock(() => setStatusUnlocked(patch));
}

/** True while a global Raindrop rate-limit pause is active. */
export async function isRateLimited(now = Date.now()) {
  const { rateLimitedUntil } = await getStatus();
  return rateLimitedUntil != null && rateLimitedUntil > now;
}

/**
 * Enter (or extend) the global Raindrop pause. Idempotent log-wise for callers.
 * @param {number} until epoch ms
 * @returns {Promise<boolean>} true if this call newly entered / extended the window
 */
export async function noteRateLimitedUntil(until) {
  return withLock(async () => {
    const status = await getStatus();
    const prev = status.rateLimitedUntil ?? 0;
    if (until <= prev) return false;
    // Real Raindrop pause supersedes any self-cap note.
    await setStatusUnlocked({ rateLimitedUntil: until, lastThrottle: null });
    return true;
  });
}

/** Clear the global pause after a successful tick past the window. */
export async function clearRateLimit() {
  return withLock(async () => {
    const status = await getStatus();
    if (status.rateLimitedUntil == null) return;
    await setStatusUnlocked({ rateLimitedUntil: null });
  });
}

export async function getLog() {
  return read(KEY.LOG, []);
}

/**
 * Rewrite `head` when it is the same level and message; otherwise null.
 * `ats` is oldest-first and includes the latest time. A first occurrence
 * has no `ats` (caller inserts `{ at, level, message }` as-is).
 * @param {{ at?: number, level?: string, message?: string, ats?: number[] }|undefined} head
 * @param {string} level
 * @param {string} message
 * @param {number} at
 * @returns {{ at: number, level: string, message: string, ats: number[] }|null}
 */
export function coalesceLogHead(head, level, message, at) {
  if (!head || head.level !== level || head.message !== message) return null;
  const prev = Array.isArray(head.ats) && head.ats.length > 0 ? head.ats : [head.at];
  const ats = [...prev, at].slice(-LOG_ATS_LIMIT);
  return { at, level, message, ats };
}

export async function appendLog(level, message, at) {
  const now = at ?? Date.now();
  let entry = { at: now, level, message };
  try {
    // Lock only the ring-buffer RMW. The archive write stays outside so
    // IndexedDB cannot block queue/pair updates, and getConfig is outside
    // so this lock cannot nest.
    entry = await withLock(async () => {
      const log = await getLog();
      const coalesced = coalesceLogHead(log[0], level, message, now);
      const stored = coalesced ?? entry;
      if (coalesced) log[0] = coalesced;
      else log.unshift(entry);
      await write(KEY.LOG, log.slice(0, LOG_LIMIT));
      return stored;
    });
  } catch (err) {
    console.error("[ers] appendLog storage failed:", err);
  }
  // Opt-in IndexedDB archive; never fail the recent write or sync path.
  try {
    const { keepLongTermLog } = await getConfig();
    if (keepLongTermLog) await appendArchiveEntry(entry);
  } catch (err) {
    console.error("[ers] log archive append failed:", err);
  }
}

export { read as _read, write as _write, writeMany as _writeMany };
