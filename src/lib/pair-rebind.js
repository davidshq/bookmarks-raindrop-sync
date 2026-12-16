// Stale-id rebind rules for pair records (docs/sync-engine.md, "Identity").
//
// Edge bookmark ids and Raindrop ids can both go stale without the user
// deleting anything: Chromium renumbers ids on a Bookmarks checksum mismatch,
// and a trashed duplicate leaves its original alive under another id. A stale
// id is resolved by URL, never by deleting:
//
//   stale Edge id     → same urlKey under edgePathAtSync, else anywhere in the
//                       synced scope; never a bookmark bound to another pair.
//   stale Raindrop id → oldest snapshot id carrying the URL that is not bound
//                       to another live bookmark (pickMoveRebindCandidate).
//
// Only a record whose URL survives nowhere becomes a delete-evidence candidate,
// and the rebind pass itself never enqueues a delete. Everything here is pure
// over (records, tree index, snapshot) so engine, migration, Match and Repair
// share one implementation.

import { primaryUrlKey, urlMatchKeys } from "./url-match.js";
import { makePairRecord, pairsView } from "./store.js";
import { pickMoveRebindCandidate } from "./move-rebind.js";
import { treeEntriesForUrl, treeEntriesByDateAdded, compareIds } from "./tree-index.js";
import { idsForUrl } from "./presence.js";

/**
 * @typedef {import("./store.js").PairRecord} PairRecord
 * @typedef {import("./store.js").PairChange} PairChange
 * @typedef {import("./tree-index.js").TreeIndex} TreeIndex
 * @typedef {import("./tree-index.js").TreeEntry} TreeEntry
 * @typedef {import("./presence.js").PresenceSnapshot} PresenceSnapshot
 */

/** Record URL, falling back to its stored key (legacy records may lack url). */
function recordUrl(record) {
  return record?.url || record?.urlKey || null;
}

/** Two URLs share a match key (same link up to normalization / tracking params). */
function urlsShareKey(a, b) {
  if (!a || !b) return false;
  const keys = new Set(urlMatchKeys(a));
  return urlMatchKeys(b).some((k) => keys.has(k));
}

/** Both sides carry dateAdded, so it alone decides identity. */
function bothDated(record, entry) {
  return typeof record?.dateAdded === "number" && typeof entry?.dateAdded === "number";
}

/**
 * A queued upload vouches for the node at its id (the record's URL lags a
 * local edit until the upload lands) — unless the job was queued for another
 * bookmark (its dateAdded differs from the node's).
 * @param {Set<string>|Map<string, number|null>|null} pending
 */
function pendingVouches(pending, entry) {
  const id = String(entry.id);
  if (!pending?.has(id)) return false;
  const jobDate = pending instanceof Map ? pending.get(id) : null;
  return (
    typeof jobDate !== "number" ||
    typeof entry.dateAdded !== "number" ||
    jobDate === entry.dateAdded
  );
}

/**
 * Whether `entry` (tree entry or bookmark node at the record's bookmark id) is
 * still the bookmark `record` is paired with. An id alone is not identity: a
 * browser can reassign every id (Edge, older Chrome) and sync, restore or
 * import can replace nodes. dateAdded survives all of that and cannot be
 * edited, so when both sides have it, it decides. Otherwise (records from
 * before it was stored) the id counts when the URLs share a match key or a
 * queued upload vouches for it; a record without a URL falls back to the id.
 * @param {PairRecord|null|undefined} record
 * @param {{ id: string, url?: string, dateAdded?: number|null }|null|undefined} entry
 * @param {Set<string>|Map<string, number|null>|null} [pendingBookmarkIds]
 *   ids with a queued upload (a Map carries each job's dateAdded)
 */
export function isPairBookmarkLive(record, entry, pendingBookmarkIds = null) {
  if (!entry?.url) return false;
  if (bothDated(record, entry)) return record.dateAdded === entry.dateAdded;
  if (pendingVouches(pendingBookmarkIds, entry)) return true;
  const url = recordUrl(record);
  if (!url) return true;
  return urlsShareKey(url, entry.url);
}

/**
 * Whether the node at a pair's bookmark id is certainly another bookmark, for
 * an upload deciding whether to write onto the pair's raindrop. dateAdded
 * decides when both sides have it. A record without it (from before it was
 * stored) counts as another bookmark only when URL, title and folder all
 * differ: a real edit rarely changes all three before the upload runs.
 * @param {PairRecord|null|undefined} record
 * @param {{ url?: string, title?: string, parentId?: string, dateAdded?: number }} node
 */
export function isDifferentBookmark(record, node) {
  if (!record) return false;
  if (bothDated(record, node)) return record.dateAdded !== node.dateAdded;
  return (
    !urlsShareKey(recordUrl(record), node.url) &&
    (record.title ?? "") !== (node.title ?? "") &&
    record.edgeParentId != null &&
    String(record.edgeParentId) !== String(node.parentId)
  );
}

/**
 * Bookmark ids that are live for the record paired to them
 * ({@link isPairBookmarkLive}).
 * @param {Record<string, PairRecord>} records
 * @param {TreeIndex} treeIndex
 * @param {Set<string>|null} [pendingBookmarkIds]
 * @returns {Set<string>}
 */
export function livePairBookmarkIds(records, treeIndex, pendingBookmarkIds = null) {
  const ids = new Set();
  for (const rec of Object.values(records || {})) {
    if (rec?.bookmarkId == null) continue;
    const bid = String(rec.bookmarkId);
    if (isPairBookmarkLive(rec, treeIndex.byId.get(bid), pendingBookmarkIds)) ids.add(bid);
  }
  return ids;
}

/** Same folder path (titles, top root down). */
function samePath(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((t, i) => t === b[i]);
}

/**
 * In-scope live bookmarks for `url` that may carry raindrop `rid`: unpaired,
 * or already paired to `rid`. Id order (treeEntriesForUrl sorts by id).
 * @returns {TreeEntry[]}
 */
export function edgeSurvivorCandidates(treeIndex, url, rid, pairs) {
  return treeEntriesForUrl(treeIndex, url).filter((entry) => {
    if (!entry.inScope) return false;
    const bound = pairs.byBookmark?.[entry.id];
    return bound == null || String(bound) === rid;
  });
}

/**
 * Find a live bookmark for a record whose bookmark id is gone from the tree
 * or now holds another bookmark: by dateAdded first, then by URL.
 * @param {PairRecord} record
 * @param {TreeIndex} treeIndex
 * @param {{ byBookmark: Record<string, string>, records?: Record<string, PairRecord> }} pairs
 *   current forward links (with records, a binding to the wrong bookmark is free)
 * @param {{ strict?: boolean }} [opts] strict: no URL fallback for a record
 *   with dateAdded (a delete must reach the paired bookmark or nothing)
 * @returns {{ entry: TreeEntry, samePath: boolean }|null}
 */
export function rebindStaleEdgeId(record, treeIndex, pairs, { strict = false } = {}) {
  const rid = String(record.raindropId);
  // The same bookmark under a new id: dateAdded finds it whatever its URL is
  // now; URL and path only break a tie (imports can share a millisecond).
  // A binding whose record names another bookmark (dateAdded) is stale.
  const free = (entry) => {
    const bound = pairs.byBookmark?.[entry.id];
    if (!entry.inScope) return false;
    if (bound == null || String(bound) === rid) return true;
    const holder = pairs.records?.[bound];
    return bothDated(holder, entry) && holder.dateAdded !== entry.dateAdded;
  };
  let dated = treeEntriesByDateAdded(treeIndex, record.dateAdded).filter(free);
  if (dated.length > 1) dated = dated.filter((e) => urlsShareKey(recordUrl(record), e.url));
  if (dated.length > 1) {
    dated = dated.filter((e) => samePath(e.path, record.edgePathAtSync));
  }
  if (dated.length === 1) {
    return { entry: dated[0], samePath: samePath(dated[0].path, record.edgePathAtSync) };
  }
  // strict (deletes): a dated record's bookmark is that one or none, never a
  // URL copy the user may never have synced.
  if (strict && typeof record.dateAdded === "number") return null;
  const url = recordUrl(record);
  if (!url) return null;
  const candidates = edgeSurvivorCandidates(treeIndex, url, rid, pairs);
  if (!candidates.length) return null;
  const underPath = candidates.filter((e) => samePath(e.path, record.edgePathAtSync));
  const pick = (underPath.length ? underPath : candidates).sort(compareIds)[0];
  return { entry: pick, samePath: underPath.length > 0 };
}

/**
 * Find a surviving raindrop for a record whose raindrop id is absent from the
 * snapshot. Oldest claimable id wins.
 * @param {PairRecord} record
 * @param {PresenceSnapshot} snapshot
 * @param {{ byBookmark: Record<string, string>, byRaindrop: Record<string, string> }} pairs
 * @param {Set<string>} liveBookmarkIds live Edge bookmark ids
 * @returns {{ raindropId: string, extras: number }|null}
 */
export function rebindStaleRaindropId(record, snapshot, pairs, liveBookmarkIds) {
  const url = recordUrl(record);
  if (!url) return null;
  const rid = String(record.raindropId);
  const items = idsForUrl(snapshot, url)
    .filter((id) => id !== rid)
    .map((id) => ({ _id: id }));
  if (!items.length) return null;
  const bid = record.bookmarkId != null ? String(record.bookmarkId) : "";
  const pick = pickMoveRebindCandidate(bid, items, pairs, liveBookmarkIds, snapshot.ids);
  if (pick.kind !== "unique" && pick.kind !== "multi") return null;
  return { raindropId: pick.rid, extras: pick.extras || 0 };
}

/** Record fields refreshed from a live tree entry. */
export function placementFromEntry(entry) {
  return {
    bookmarkId: entry.id,
    edgeParentId: entry.parentId,
    edgePathAtSync: entry.path,
    dateAdded: entry.dateAdded ?? null,
  };
}

/**
 * Walk every record and resolve stale ids by URL.
 *
 * Edge side runs whenever a tree index is given. Raindrop side runs only when
 * `snapshot` is usable for URL lookups (complete, fresh, URL-indexed); pass
 * null otherwise. Records written after the export began
 * (lastSeenRaindropAt > snapshot.at) are never judged absent.
 *
 * @param {{
 *   records: Record<string, PairRecord>,
 *   treeIndex: TreeIndex,
 *   snapshot?: PresenceSnapshot|null,
 *   urlHints?: Map<string, string>|null,
 *   pendingBookmarkIds?: Set<string>|null,
 *   now?: number,
 * }} input
 *   `urlHints` maps raindrop id → link from another listing (Trash) for
 *   id-only records the tree and export cannot fill. `pendingBookmarkIds`
 *   are bookmark ids with a queued upload ({@link isPairBookmarkLive}).
 * @returns {{
 *   records: Record<string, PairRecord>,
 *   changes: PairChange[],
 *   edgeRebinds: { raindropId: string, from: string|null, to: string, title: string|null, samePath: boolean }[],
 *   raindropRebinds: { from: string, to: string, bookmarkId: string|null, title: string|null, replacedBookmarkId: string|null }[],
 *   staleEdge: string[],
 *   raindropCandidates: string[],
 *   unresolvedRaindrop: string[],
 * }}
 */
export function rebindPass({
  records: input,
  treeIndex,
  snapshot = null,
  urlHints = null,
  pendingBookmarkIds = null,
  now = Date.now(),
}) {
  /** @type {Record<string, PairRecord>} */
  const records = {};
  for (const [rid, rec] of Object.entries(input || {})) records[rid] = { ...rec };
  /** @type {PairChange[]} */
  const changes = [];
  const edgeRebinds = [];
  const raindropRebinds = [];
  const staleEdge = [];
  const raindropCandidates = [];
  const unresolvedRaindrop = [];

  // One mutable index, updated as rebinds land (rebuilding per record is
  // quadratic after a full Chromium renumber).
  const { byBookmark, byRaindrop } = pairsView({ records });
  const view = { byBookmark, byRaindrop };

  // Fill URL for id-only records (v1 migration, old callers). The raindrop's
  // own link wins: after a renumber the node at the old id may be another
  // bookmark. The node fills only when the export has no link for the id, and
  // lends its placement only when its URL agrees.
  for (const [rid, rec] of Object.entries(records)) {
    if (rec.url) continue;
    const entry = rec.bookmarkId != null ? treeIndex.byId.get(String(rec.bookmarkId)) : null;
    const url = snapshot?.urlById?.get(rid) ?? urlHints?.get(rid) ?? entry?.url ?? null;
    if (!url) continue;
    const placed = entry && isPairBookmarkLive({ url }, entry) ? entry : null;
    const next = makePairRecord(rid, {
      ...rec,
      ...(placed ? placementFromEntry(placed) : {}),
      url,
      urlKey: primaryUrlKey(url),
      title: rec.title ?? placed?.title ?? null,
      ...(placed ? { lastSeenEdgeAt: now } : {}),
    });
    changes.push({ type: "fill", raindropId: rid, bookmarkId: rec.bookmarkId, record: next });
    records[rid] = next;
  }

  // Edge side: bookmark id gone from the tree, or reused by another bookmark.
  const entryOf = (rec) =>
    rec?.bookmarkId != null ? treeIndex.byId.get(String(rec.bookmarkId)) : undefined;
  // Pull-updates before the record kept pace left records on the raindrop's
  // old URL while the bookmark took the new one. The raindrop's current link
  // matching the bookmark is the pair: heal the record instead of rebinding.
  const driftedUrl = (rid, rec) => {
    const current = snapshot?.urlById?.get(rid);
    const entry = entryOf(rec);
    if (!current || !entry?.url || urlsShareKey(recordUrl(rec), entry.url)) return null;
    if (!urlsShareKey(current, entry.url)) return null;
    return bothDated(rec, entry) && rec.dateAdded !== entry.dateAdded ? null : current;
  };
  const edgeLive = (rid, rec) =>
    !!rec &&
    rec.bookmarkId != null &&
    (isPairBookmarkLive(rec, entryOf(rec), pendingBookmarkIds) || driftedUrl(rid, rec) != null);
  // A reused id is free for the pair whose bookmark it now is (renumbers can
  // swap or chain ids between pairs).
  for (const [bid, rid] of Object.entries(byBookmark)) {
    if (treeIndex.byId.has(bid) && !edgeLive(rid, records[rid])) {
      delete byBookmark[bid];
      delete byRaindrop[rid];
    }
  }
  for (const rid of Object.keys(records).sort(compareIds)) {
    const rec = records[rid];
    if (!rec) continue;
    const bid = rec.bookmarkId != null ? String(rec.bookmarkId) : null;
    if (edgeLive(rid, rec)) {
      const healed = driftedUrl(rid, rec);
      // Backfill dateAdded (records from before it was stored) only from a
      // node whose URL already vouches for it, never on a pending-job pass.
      const entry = entryOf(rec);
      const backfill =
        rec.dateAdded == null &&
        typeof entry?.dateAdded === "number" &&
        (healed || isPairBookmarkLive(rec, entry))
          ? entry.dateAdded
          : null;
      if (healed || backfill != null) {
        const next = makePairRecord(rid, {
          ...rec,
          ...(healed ? { url: healed, urlKey: primaryUrlKey(healed) } : {}),
          ...(backfill != null ? { dateAdded: backfill } : {}),
          lastSeenEdgeAt: now,
        });
        changes.push({ type: "fill", raindropId: rid, bookmarkId: rec.bookmarkId, record: next });
        records[rid] = next;
      }
      continue;
    }
    const hit = rebindStaleEdgeId(rec, treeIndex, view);
    if (!hit) {
      staleEdge.push(rid);
      continue;
    }
    const next = makePairRecord(rid, {
      ...rec,
      ...placementFromEntry(hit.entry),
      lastSeenEdgeAt: now,
    });
    changes.push({ type: "edge", raindropId: rid, fromBookmarkId: bid, record: next });
    if (bid != null && byBookmark[bid] === rid) delete byBookmark[bid];
    byBookmark[hit.entry.id] = rid;
    byRaindrop[rid] = hit.entry.id;
    edgeRebinds.push({
      raindropId: rid,
      from: bid,
      to: hit.entry.id,
      title: rec.title || hit.entry.title || null,
      samePath: hit.samePath,
    });
    records[rid] = next;
  }

  if (snapshot) {
    const liveBookmarkIds = livePairBookmarkIds(records, treeIndex, pendingBookmarkIds);
    for (const rid of Object.keys(records).sort(compareIds)) {
      const rec = records[rid];
      if (!rec || snapshot.ids.has(rid)) continue;
      if (rec.lastSeenRaindropAt != null && rec.lastSeenRaindropAt > snapshot.at) continue;
      if (!recordUrl(rec)) {
        unresolvedRaindrop.push(rid);
        continue;
      }
      const hit = rebindStaleRaindropId(rec, snapshot, view, liveBookmarkIds);
      // A record already on the survivor may only be replaced when its own
      // bookmark id is dead (the renumber + fork shape: merge into one pair).
      const occupant = hit ? records[hit.raindropId] : null;
      const occupantLive =
        occupant?.bookmarkId != null &&
        isPairBookmarkLive(
          occupant,
          treeIndex.byId.get(String(occupant.bookmarkId)),
          pendingBookmarkIds
        );
      if (!hit || occupantLive) {
        raindropCandidates.push(rid);
        continue;
      }
      const next = makePairRecord(hit.raindropId, { ...rec, lastSeenRaindropAt: now });
      changes.push({
        type: "raindrop",
        fromRaindropId: rid,
        toRaindropId: hit.raindropId,
        replacesBookmarkId: occupant ? occupant.bookmarkId : null,
        record: next,
      });
      if (
        occupant?.bookmarkId != null &&
        byBookmark[String(occupant.bookmarkId)] === hit.raindropId
      ) {
        delete byBookmark[String(occupant.bookmarkId)];
      }
      raindropRebinds.push({
        from: rid,
        to: hit.raindropId,
        bookmarkId: rec.bookmarkId,
        title: rec.title || rec.url || null,
        replacedBookmarkId: occupant ? occupant.bookmarkId : null,
      });
      delete records[rid];
      records[hit.raindropId] = next;
      delete byRaindrop[rid];
      if (rec.bookmarkId != null) {
        byBookmark[String(rec.bookmarkId)] = hit.raindropId;
        byRaindrop[hit.raindropId] = String(rec.bookmarkId);
      }
    }
  }

  return {
    records,
    changes,
    edgeRebinds,
    raindropRebinds,
    staleEdge,
    raindropCandidates,
    unresolvedRaindrop,
  };
}

/** Max individual "Rebound:" lines per pass; the rest go in one summary line. */
export const REBIND_LOG_LINES = 20;

/**
 * Activity-log lines for applied rebinds.
 * @param {{ edgeRebinds: { title: string|null, to: string }[], raindropRebinds: { title: string|null, to: string }[] }} pass
 * @returns {string[]}
 */
export function rebindLogLines({ edgeRebinds, raindropRebinds }) {
  const lines = [
    ...edgeRebinds.map((r) => `Rebound: ${r.title || r.to} (Edge id changed)`),
    ...raindropRebinds.map((r) => `Rebound: ${r.title || r.to} (Raindrop id changed)`),
  ];
  if (lines.length <= REBIND_LOG_LINES) return lines;
  const shown = lines.slice(0, REBIND_LOG_LINES);
  shown.push(
    `Rebound ${lines.length - REBIND_LOG_LINES} more pair(s) by URL ` +
      `(${edgeRebinds.length} Edge, ${raindropRebinds.length} Raindrop in total).`
  );
  return shown;
}
