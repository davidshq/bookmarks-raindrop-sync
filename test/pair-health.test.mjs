// Pair health (design D9): counts from records + tree + snapshot, no requests.

import assert from "node:assert/strict";
import { test } from "vitest";
import {
  computePairHealth,
  describePairHealth,
  pairHealthNeedsRepair,
} from "../src/lib/pair-health.js";
import { treeIndexFromList } from "../src/lib/tree-index.js";
import { buildSnapshot } from "../src/lib/presence.js";
import { makePairRecord } from "../src/lib/store.js";

test("health counts with every category populated", () => {
  const tree = treeIndexFromList([
    { id: "b1", url: "https://h.example/live" }, // paired live↔live
    { id: "b2", url: "https://h.example/ghost" }, // paired to a gone raindrop
    { id: "b3", url: "https://h.example/edge-only" }, // no raindrop has it
    { id: "b4", url: "https://h.example/dup" }, // Edge duplicate group
    { id: "b5", url: "https://h.example/dup/" },
    { id: "b6", url: "https://h.example/private", inScope: false }, // excluded
  ]);
  const snapshot = buildSnapshot(
    [
      "id,url",
      "1,https://h.example/live",
      "3,https://h.example/rd-only",
      "4,https://h.example/rd-dup",
      "5,https://h.example/rd-dup",
      "6,https://h.example/stale-edge",
      "7,https://h.example/dup",
    ].join("\n"),
    { at: 1_000 }
  );
  const records = {
    1: makePairRecord("1", { bookmarkId: "b1", url: "https://h.example/live" }),
    2: makePairRecord("2", { bookmarkId: "b2", url: "https://h.example/ghost" }),
    6: makePairRecord("6", { bookmarkId: "gone", url: "https://h.example/stale-edge" }),
  };
  const h = computePairHealth({ records, treeIndex: tree, snapshot, now: 61_000 });
  assert.equal(h.pairs, 3);
  assert.equal(h.liveLive, 1);
  assert.equal(h.staleEdgeId, 1, "record 6's bookmark id is gone");
  assert.equal(h.staleRaindropId, 1, "record 2's raindrop id is gone");
  assert.equal(h.edgeOnlyUrls, 2, "ghost + edge-only (excluded copy not counted)");
  assert.equal(h.raindropOnlyUrls, 3, "rd-only, rd-dup, stale-edge");
  assert.equal(h.duplicateUrlGroupsEdge, 1);
  assert.equal(h.duplicateUrlGroupsRaindrop, 1);
  assert.equal(h.snapshotAgeMs, 60_000);
  assert.equal(h.complete, true);
  assert.equal(pairHealthNeedsRepair(h), true);
});

test("without a URL index Raindrop-side URL counts are unknown, not zero", () => {
  const tree = treeIndexFromList([{ id: "b1", url: "https://h.example/a" }]);
  const restored = {
    at: 0,
    ids: new Set(["1"]),
    byUrlKey: new Map(),
    urlById: new Map(),
    complete: true,
    urlIndexed: false,
  };
  const records = { 1: makePairRecord("1", { bookmarkId: "b1", url: "https://h.example/a" }) };
  const h = computePairHealth({ records, treeIndex: tree, snapshot: restored, now: 0 });
  assert.equal(h.liveLive, 1);
  assert.equal(h.edgeOnlyUrls, null);
  assert.equal(h.raindropOnlyUrls, null);
  assert.equal(h.duplicateUrlGroupsRaindrop, null);
  assert.equal(pairHealthNeedsRepair(h), false);

  const none = computePairHealth({ records, treeIndex: tree, snapshot: null, now: 0 });
  assert.equal(none.staleRaindropId, null, "unknown without a snapshot");
  assert.equal(none.liveLive, null, "live↔live is unknown without a snapshot, not zero");
});

test("a pair id reused by another bookmark counts as a stale Edge id", () => {
  const tree = treeIndexFromList([{ id: "b1", url: "https://unrelated.example/" }]);
  const records = { 1: makePairRecord("1", { bookmarkId: "b1", url: "https://h.example/live" }) };
  const h = computePairHealth({ records, treeIndex: tree, snapshot: null, now: 0 });
  assert.equal(h.staleEdgeId, 1);
});

/** A PairHealth literal for the view-model tests. */
function health(over = {}) {
  return {
    at: 0,
    pairs: 5540,
    liveLive: 5526,
    staleEdgeId: 12,
    staleRaindropId: 2,
    edgeOnlyUrls: 31,
    raindropOnlyUrls: 4,
    duplicateUrlGroupsEdge: 17,
    duplicateUrlGroupsRaindrop: 3,
    snapshotAt: 0,
    snapshotAgeMs: 0,
    complete: true,
    urlIndexed: true,
    ...over,
  };
}

const rowsByKey = (view) =>
  Object.fromEntries(view.groups.flatMap((g) => g.rows).map((r) => [r.key, r]));
const segSum = (view) => view.segments.reduce((a, s) => a + s.count, 0);

test("describePairHealth: complete export gives plain rows, headline and footer", () => {
  const view = describePairHealth(health(), 14 * 60_000);
  assert.deepEqual(
    view.groups.map((g) => g.title),
    ["Linked (5,540)", "Not linked", "Duplicates"]
  );
  const rows = rowsByKey(view);
  assert.equal(rows.liveLive.label, "Both sides present");
  assert.equal(rows.liveLive.value, 5526);
  assert.equal(rows.liveLive.attention, false);
  assert.equal(rows.staleEdgeId.label, "Edge bookmark not found");
  assert.equal(rows.staleEdgeId.attention, true);
  assert.equal(rows.staleRaindropId.attention, false, "a Raindrop delete in progress is no alarm");
  assert.ok(rows.edgeOnlyUrls.help, "Not linked rows carry an explanation");
  assert.match(view.headline, /^5,526 of 5,540 links are healthy/);
  assert.equal(
    view.footer,
    "Raindrop counts come from the export taken 14 minutes ago. Updated after each Raindrop check."
  );
  assert.equal(segSum(view), 5540);
  for (const r of Object.values(rows)) assert.doesNotMatch(r.label, /live↔live|stale/);
});

test("describePairHealth: a pair dead on both sides is counted once in the bar", () => {
  // 10 pairs: 7 healthy, 2 Edge-gone (one of them also Raindrop-gone), 1 Raindrop-gone only.
  const view = describePairHealth(
    health({ pairs: 10, liveLive: 7, staleEdgeId: 2, staleRaindropId: 2 }),
    0
  );
  assert.equal(segSum(view), 10);
  assert.deepEqual(
    view.segments.map((s) => [s.key, s.count]),
    [
      ["healthy", 7],
      ["edgeGone", 2],
      ["raindropGone", 1],
    ]
  );
});

test("describePairHealth: without a snapshot unknown rows are null, not zero", () => {
  const view = describePairHealth(
    health({
      liveLive: null,
      staleEdgeId: 3,
      staleRaindropId: null,
      edgeOnlyUrls: null,
      raindropOnlyUrls: null,
      duplicateUrlGroupsRaindrop: null,
      snapshotAt: null,
      snapshotAgeMs: null,
      complete: false,
      urlIndexed: false,
    }),
    0
  );
  const rows = rowsByKey(view);
  for (const k of [
    "liveLive",
    "staleRaindropId",
    "edgeOnlyUrls",
    "raindropOnlyUrls",
    "duplicateUrlGroupsRaindrop",
  ]) {
    assert.equal(rows[k].value, null, `${k} is unknown`);
    assert.equal(rows[k].attention, false);
  }
  assert.equal(rows.staleEdgeId.value, 3);
  assert.equal(rows.duplicateUrlGroupsEdge.value, 17);
  assert.match(view.headline, /^5,540 Edge bookmarks are linked to raindrops\./);
  assert.match(view.footer, /^No Raindrop export yet\./);
  assert.equal(segSum(view), 5540);
  assert.deepEqual(
    view.segments.map((s) => s.key),
    ["unknown", "edgeGone"]
  );
});

test("describePairHealth: URL counts unknown when the snapshot has no URL index; incomplete export noted", () => {
  const view = describePairHealth(
    health({
      edgeOnlyUrls: null,
      raindropOnlyUrls: null,
      duplicateUrlGroupsRaindrop: null,
      urlIndexed: false,
      complete: false,
    }),
    3 * 3_600_000
  );
  const rows = rowsByKey(view);
  assert.equal(rows.liveLive.value, 5526);
  assert.equal(rows.edgeOnlyUrls.value, null);
  assert.equal(rows.raindropOnlyUrls.value, null);
  assert.match(view.footer, /export taken 3 hours ago \(incomplete\)\./);
});

test("describePairHealth: healthy install needs no repair and drops empty segments", () => {
  const view = describePairHealth(
    health({ liveLive: 5540, staleEdgeId: 0, staleRaindropId: 0 }),
    0
  );
  assert.deepEqual(
    view.segments.map((s) => s.key),
    ["healthy"]
  );
  assert.match(view.footer, /taken just now/);
  assert.equal(describePairHealth(null), null);
});

test("only a stale Edge id offers Repair; a raindrop missing from the export does not", () => {
  // Repair would prune a raindrop-gone pair and drop its queued delete, so the
  // next sync would re-upload a bookmark the user deleted in Raindrop.
  const rdGone = health({ liveLive: 5538, staleEdgeId: 0, staleRaindropId: 2 });
  assert.equal(pairHealthNeedsRepair(rdGone), false);
  assert.equal(pairHealthNeedsRepair(health({ staleEdgeId: 1, staleRaindropId: 0 })), true);
  assert.equal(pairHealthNeedsRepair(null), false);
});
