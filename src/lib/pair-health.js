// Pair health for Options → Status (docs/sync-engine.md, "Pair health and Repair").
//
// Computed from the pair records, the Edge tree and the presence snapshot with
// no extra requests, after each completed reconcile finish and after Repair
// apply. The Status page only renders the stored result; it never fetches the
// export itself. URL counts use each URL's primary match key and only Edge
// bookmarks in the synced scope.

import { primaryUrlKey } from "./url-match.js";
import { isPairBookmarkLive } from "./pair-rebind.js";

/**
 * @typedef {{
 *   at: number,
 *   pairs: number,
 *   liveLive: number|null,
 *   staleEdgeId: number,
 *   staleRaindropId: number|null,
 *   edgeOnlyUrls: number|null,
 *   raindropOnlyUrls: number|null,
 *   duplicateUrlGroupsEdge: number,
 *   duplicateUrlGroupsRaindrop: number|null,
 *   snapshotAt: number|null,
 *   snapshotAgeMs: number|null,
 *   complete: boolean,
 *   urlIndexed: boolean,
 * }} PairHealth
 *
 * Counts that need the snapshot are null when there is none; URL counts on the
 * Raindrop side are null when the snapshot has no URL index (restored ids only).
 */

/**
 * @param {{
 *   records: Record<string, import("./store.js").PairRecord>,
 *   treeIndex: import("./tree-index.js").TreeIndex,
 *   snapshot?: import("./presence.js").PresenceSnapshot|null,
 *   now?: number,
 * }} input
 * @returns {PairHealth}
 */
export function computePairHealth({ records, treeIndex, snapshot = null, now = Date.now() }) {
  let liveLive = 0;
  let staleEdgeId = 0;
  let staleRaindropId = 0;
  for (const [rid, rec] of Object.entries(records || {})) {
    const edgeLive =
      rec?.bookmarkId != null &&
      isPairBookmarkLive(rec, treeIndex.byId.get(String(rec.bookmarkId)));
    const rdLive = snapshot ? snapshot.ids.has(rid) : null;
    if (!edgeLive) staleEdgeId++;
    if (rdLive === false) staleRaindropId++;
    if (edgeLive && rdLive) liveLive++;
  }

  /** @type {Map<string, number>} */
  const edgeKeys = new Map();
  for (const entry of treeIndex.byId.values()) {
    if (!entry.inScope) continue;
    const key = primaryUrlKey(entry.url);
    if (key) edgeKeys.set(key, (edgeKeys.get(key) || 0) + 1);
  }
  let duplicateUrlGroupsEdge = 0;
  for (const n of edgeKeys.values()) if (n > 1) duplicateUrlGroupsEdge++;

  const urlIndexed = !!snapshot?.urlIndexed;
  let edgeOnlyUrls = null;
  let raindropOnlyUrls = null;
  let duplicateUrlGroupsRaindrop = null;
  if (urlIndexed) {
    /** @type {Map<string, number>} */
    const rdKeys = new Map();
    for (const url of snapshot.urlById.values()) {
      const key = primaryUrlKey(url);
      if (key) rdKeys.set(key, (rdKeys.get(key) || 0) + 1);
    }
    edgeOnlyUrls = 0;
    for (const [key] of edgeKeys) {
      // byUrlKey holds every match key, so query / slash noise is not "Edge-only".
      if (!snapshot.byUrlKey.has(key)) edgeOnlyUrls++;
    }
    const edgeAllKeys = new Set(treeIndex.byUrlKey.keys());
    raindropOnlyUrls = 0;
    duplicateUrlGroupsRaindrop = 0;
    for (const [key, n] of rdKeys) {
      if (n > 1) duplicateUrlGroupsRaindrop++;
      if (!edgeAllKeys.has(key)) raindropOnlyUrls++;
    }
  }

  return {
    at: now,
    pairs: Object.keys(records || {}).length,
    liveLive: snapshot ? liveLive : null,
    staleEdgeId,
    staleRaindropId: snapshot ? staleRaindropId : null,
    edgeOnlyUrls,
    raindropOnlyUrls,
    duplicateUrlGroupsEdge,
    duplicateUrlGroupsRaindrop,
    snapshotAt: snapshot?.at ?? null,
    snapshotAgeMs: snapshot ? Math.max(0, now - snapshot.at) : null,
    complete: !!snapshot?.complete,
    urlIndexed,
  };
}

// User-facing names for each count. Engine terms: live↔live, stale Edge id,
// stale Raindrop id.
const PAIR_HEALTH_LABELS = Object.freeze({
  liveLive: "Both sides present",
  staleEdgeId: "Edge bookmark not found",
  staleRaindropId: "Raindrop not found",
  edgeOnlyUrls: "Only in Edge",
  raindropOnlyUrls: "Only in Raindrop",
  duplicateUrlGroupsEdge: "URLs saved more than once in Edge",
  duplicateUrlGroupsRaindrop: "URLs saved more than once in Raindrop",
});

const PAIR_HEALTH_HELP = Object.freeze({
  liveLive: "The Edge bookmark and its raindrop both exist.",
  staleEdgeId:
    "The link points at a bookmark id Edge no longer has, usually because Edge renumbered " +
    "its ids. Repair finds the bookmark again by URL.",
  staleRaindropId:
    "The raindrop is not in the latest Raindrop export. Usually a Raindrop delete on its way " +
    "to Edge. If it stays, check Delete settings.",
  edgeOnlyUrls: "URLs in the synced folders with no raindrop.",
  raindropOnlyUrls: "Raindrop URLs with no Edge bookmark.",
});

/** Minutes since the snapshot, or null when there is none. */
function snapshotAgeMinutes(h, now) {
  return h.snapshotAt != null ? Math.max(0, Math.round((now - h.snapshotAt) / 60000)) : null;
}

/** "just now", "1 minute ago", "14 minutes ago", "3 hours ago". */
function agoText(minutes) {
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return `${Math.round(minutes / 60)} hours ago`;
}

/**
 * @typedef {{
 *   key: string, label: string, help: string|null,
 *   value: number|null, attention: boolean,
 * }} PairHealthRow
 * `value` null means "needs an export" (unknown, not zero).
 */

/**
 * View model for the Status "Bookmark links" table (no DOM, so it is testable).
 * Bar segments partition `pairs` exactly; rows keep the real per-side counts,
 * which can overlap when a pair is dead on both sides.
 * @param {PairHealth|null|undefined} h
 * @param {number} [now]
 * @returns {{
 *   headline: string,
 *   groups: { title: string, rows: PairHealthRow[] }[],
 *   segments: { key: "healthy"|"edgeGone"|"raindropGone"|"unknown", label: string, count: number }[],
 *   footer: string,
 * }|null}
 */
export function describePairHealth(h, now = Date.now()) {
  if (!h) return null;
  const L = PAIR_HEALTH_LABELS;
  const row = (key, value, { attention = false } = {}) => ({
    key,
    label: L[key],
    help: PAIR_HEALTH_HELP[key] ?? null,
    value: value ?? null,
    attention: attention && (value ?? 0) > 0,
  });
  const pairs = h.pairs.toLocaleString();
  const headline =
    h.liveLive == null
      ? `${pairs} Edge bookmark${h.pairs === 1 ? " is" : "s are"} linked to raindrops.`
      : `${h.liveLive.toLocaleString()} of ${pairs} links are healthy: the bookmark is in Edge and in Raindrop.`;

  /** @type {{ key: any, label: string, count: number }[]} */
  const segments =
    h.liveLive == null
      ? [
          { key: "unknown", label: "Unknown until export", count: h.pairs - h.staleEdgeId },
          { key: "edgeGone", label: L.staleEdgeId, count: h.staleEdgeId },
        ]
      : [
          { key: "healthy", label: "Healthy", count: h.liveLive },
          { key: "edgeGone", label: L.staleEdgeId, count: h.staleEdgeId },
          {
            key: "raindropGone",
            label: "Raindrop not found (Edge present)",
            count: Math.max(0, h.pairs - h.liveLive - h.staleEdgeId),
          },
        ];

  const age = snapshotAgeMinutes(h, now);
  const footer =
    age == null
      ? "No Raindrop export yet. Raindrop-side counts appear after the next Raindrop check."
      : `Raindrop counts come from the export taken ${agoText(age)}` +
        `${h.complete ? "" : " (incomplete)"}. Updated after each Raindrop check.`;

  return {
    headline,
    groups: [
      {
        title: `Linked (${pairs})`,
        rows: [
          row("liveLive", h.liveLive),
          row("staleEdgeId", h.staleEdgeId, { attention: true }),
          // Not an alarm: a Raindrop delete in progress looks exactly like this.
          row("staleRaindropId", h.staleRaindropId),
        ],
      },
      {
        title: "Not linked",
        rows: [row("edgeOnlyUrls", h.edgeOnlyUrls), row("raindropOnlyUrls", h.raindropOnlyUrls)],
      },
      {
        title: "Duplicates",
        rows: [
          row("duplicateUrlGroupsEdge", h.duplicateUrlGroupsEdge),
          row("duplicateUrlGroupsRaindrop", h.duplicateUrlGroupsRaindrop),
        ],
      },
    ],
    segments: segments.filter((s) => s.count > 0),
    footer,
  };
}

/**
 * True when Status should offer Repair pairs: only for Edge bookmarks that
 * are not found (Edge renumbered its ids), which Repair rebinds by URL. A
 * raindrop missing from the export is not a trigger: that is what a Raindrop
 * delete looks like until a second export confirms it, and Repair would prune
 * the pair, drop the queued delete and let the next sync re-upload the
 * bookmark.
 * @param {PairHealth|null|undefined} h
 */
export function pairHealthNeedsRepair(h) {
  return !!h && h.staleEdgeId > 0;
}
