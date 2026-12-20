// Pair records (design D1/D2): record writes, derived indexes, and the
// one-shot v1 → v2 migration (memo invariant 6: migration drops ghosts).

import assert from "node:assert/strict";
import { test } from "vitest";
import {
  setupEngine,
  edgeBookmark,
  edgeFolder,
  jobsOfKind,
  storage,
  warmPresence,
  renumberBookmarks,
} from "./helpers/engine.mjs";

test("record written on sync carries url, placement and timestamps", async () => {
  const { eng, root } = await setupEngine();
  const folder = await edgeFolder("1", "Dev");
  const bm = await edgeBookmark(folder.id, "Docs", "https://docs.example/a");
  await eng.queue.enqueue(bm.id);
  await eng.sync.drain();

  const rid = await eng.store.getRaindropId(bm.id);
  assert.ok(rid);
  const rec = await eng.store.getPairRecord(rid);
  assert.equal(rec.bookmarkId, bm.id);
  assert.equal(rec.url, "https://docs.example/a");
  assert.equal(rec.urlKey, "https://docs.example/a");
  assert.equal(rec.dateAdded, bm.dateAdded, "bookmark dateAdded recorded");
  assert.equal(rec.title, "Docs");
  assert.equal(rec.edgeParentId, folder.id);
  assert.deepEqual(rec.edgePathAtSync, ["Favorites bar", "Dev"]);
  assert.ok(rec.collectionId, "Raindrop collection recorded");
  assert.notEqual(rec.collectionId, String(root._id), "nested collection, not the root");
  assert.ok(rec.lastSeenEdgeAt > 0 && rec.lastSeenRaindropAt > 0);

  const stored = storage.get("pairs");
  assert.equal(stored.v, 2);
  assert.ok(stored.records[rid], "records keyed by raindrop id");
  assert.equal(stored.byBookmark, undefined, "indexes are not persisted");
});

test("indexes rebuild after add, rebind and remove without a separate index write", async () => {
  const { eng } = await setupEngine();
  await eng.store.recordSynced("b1", "r1", { url: "https://x.example/" });
  await eng.store.recordSynced("b2", "r2", { url: "https://y.example/" });
  let pairs = await eng.store.getPairs();
  assert.deepEqual(pairs.byBookmark, { b1: "r1", b2: "r2" });
  assert.deepEqual(pairs.byUrlKey["https://x.example/"], ["r1"]);

  // Re-pairing b1 drops its old forward link.
  await eng.store.recordSynced("b1", "r9", { url: "https://x.example/" });
  pairs = await eng.store.getPairs();
  assert.equal(pairs.records.r1, undefined);
  assert.equal(await eng.store.getRaindropId("b1"), "r9");
  assert.equal(await eng.store.getBookmarkIdForRaindrop("r9"), "b1");

  // Rebind (Edge side) is visible on the next read.
  const rec = pairs.records.r2;
  const applied = await eng.store.applyPairChanges([
    { type: "edge", raindropId: "r2", fromBookmarkId: "b2", record: { ...rec, bookmarkId: "b7" } },
  ]);
  assert.equal(applied.length, 1);
  assert.equal(await eng.store.getRaindropId("b7"), "r2");
  assert.equal(await eng.store.hasSynced("b2"), false);

  // A change computed against stale state does not apply.
  const stale = await eng.store.applyPairChanges([
    { type: "edge", raindropId: "r2", fromBookmarkId: "b2", record: { ...rec, bookmarkId: "b8" } },
  ]);
  assert.equal(stale.length, 0, "concurrent change wins");

  // A renumber can swap ids between two pairs; one batch applies both moves.
  const { r9, r2 } = (await eng.store.getPairs()).records;
  const swapped = await eng.store.applyPairChanges([
    { type: "edge", raindropId: "r9", fromBookmarkId: "b1", record: { ...r9, bookmarkId: "b7" } },
    { type: "edge", raindropId: "r2", fromBookmarkId: "b7", record: { ...r2, bookmarkId: "b1" } },
  ]);
  assert.equal(swapped.length, 2, "swap applies");
  assert.equal(await eng.store.getRaindropId("b7"), "r9");
  assert.equal(await eng.store.getRaindropId("b1"), "r2");
  // Swap back so the rest of the test sees its original state.
  await eng.store.applyPairChanges([
    { type: "edge", raindropId: "r9", fromBookmarkId: "b7", record: { ...r9, bookmarkId: "b1" } },
    { type: "edge", raindropId: "r2", fromBookmarkId: "b1", record: { ...r2, bookmarkId: "b7" } },
  ]);

  await eng.store.forgetPairByRaindrop("r2");
  await eng.store.forgetSynced("b1");
  assert.deepEqual((await eng.store.getPairs()).byBookmark, {});
});

/** Seed a legacy v1 map as older versions stored it. */
async function seedV1(byBookmark) {
  const byRaindrop = {};
  for (const [b, r] of Object.entries(byBookmark)) byRaindrop[r] = b;
  storage.set("pairs", { byBookmark, byRaindrop });
  storage.set("reconcile", {
    cursorPage: 0,
    seenAcc: ["1"],
    parkedAliveIds: ["2"],
    aliveConfirmOffset: 3,
  });
}

test("migration keeps live pairs, rebinds by URL, drops ghosts (invariant 6)", async () => {
  const { eng, mock, root } = await setupEngine();
  const live = mock._seedRich(root._id, { link: "https://m.example/live", title: "live" });
  const survivor = mock._seedRich(root._id, { link: "https://m.example/forked", title: "orig" });
  const renamedTarget = mock._seedRich(root._id, {
    link: "https://m.example/renum",
    title: "renum",
  });

  const liveBm = await edgeBookmark("1", "live", "https://m.example/live");
  const forkBm = await edgeBookmark("1", "forked", "https://m.example/forked");
  const renumBm = await edgeBookmark("1", "renum", "https://m.example/renum");

  await seedV1({
    [liveBm.id]: String(live._id), // both alive
    [forkBm.id]: "88888", // raindrop trashed fork; URL alive as `survivor`
    old_renum_id: String(renamedTarget._id), // Edge id renumbered; URL alive in tree
    dead_dead: "99999", // both gone, no URL anywhere
  });
  // Legacy reconcile keys go on first load.
  const view = await eng.store.ensurePairsMigrated();
  assert.equal(view.migrationPartial, true, "id-only records until URLs are filled");
  const rs = storage.get("reconcile");
  assert.equal("seenAcc" in rs || "parkedAliveIds" in rs || "aliveConfirmOffset" in rs, false);
  assert.ok(storage.get("pairsV1Backup"), "v1 map backed up");

  await eng.sync.drain(); // drain completes the migration with a client
  const pairs = await eng.store.getPairs();
  assert.equal(pairs.migrationPartial, false);
  assert.equal(pairs.byBookmark[liveBm.id], String(live._id), "kept");
  assert.equal(pairs.byBookmark[forkBm.id], String(survivor._id), "Raindrop id rebound");
  assert.equal(pairs.byBookmark[renumBm.id], String(renamedTarget._id), "Edge id rebound");
  assert.equal(pairs.records["99999"], undefined, "unresolvable ghost dropped");
  assert.equal(Object.keys(pairs.records).length, 3);
  assert.equal(pairs.records[String(live._id)].url, "https://m.example/live", "url filled");

  const log = (await eng.store.getLog()).map((l) => l.message);
  const summary = log.filter((m) => m.startsWith("Pair migration:"));
  assert.equal(summary.length, 1, "one summary line");
  assert.match(summary[0], /kept 3, rebound 2 \(1 Edge id, 1 Raindrop id\), dropped 1/);
  assert.equal((await jobsOfKind(eng, "delete-edge")).length, 0, "migration never deletes");
  assert.equal((await jobsOfKind(eng, "delete-raindrop")).length, 0);
});

test("export unavailable at migration: partial, absence deletes blocked, retried later", async () => {
  const { eng, mock, root } = await setupEngine();
  const alive = mock._seedRich(root._id, { link: "https://p.example/a", title: "a" });
  const bmA = await edgeBookmark("1", "a", "https://p.example/a");
  const bmGone = await edgeBookmark("1", "gone", "https://p.example/gone");
  await seedV1({ [bmA.id]: String(alive._id), [bmGone.id]: "4242" });
  await eng.store.ensurePairsMigrated();

  const realExport = mock.exportRaindropsCsv;
  mock.exportRaindropsCsv = async () => {
    throw new Error("export 502");
  };
  await eng.sync.drain();
  let pairs = await eng.store.getPairs();
  assert.equal(pairs.migrationPartial, true, "partial without an export");
  assert.equal(pairs.records[String(alive._id)].url, "https://p.example/a", "tree side filled");
  assert.ok(
    (await eng.store.getLog()).some((l) => /Raindrop export unavailable/.test(l.message)),
    "partial migration logged"
  );

  // Next wake with a working export completes migration first, then deletes
  // run on a complete snapshot (4242 has no survivor → candidate).
  mock.exportRaindropsCsv = realExport;
  await eng.reconcile.reconcile({ force: true });
  pairs = await eng.store.getPairs();
  assert.equal(pairs.migrationPartial, false, "completed on a later wake");
  assert.ok(
    (await jobsOfKind(eng, "delete-edge")).some((j) => j.raindropId === "4242"),
    "absence deletes resume once migration is complete"
  );
});

test("absence deletes stay off while migrationPartial is set", async () => {
  const { eng, mock, root } = await setupEngine();
  mock._seedRich(root._id, { link: "https://q.example/keep", title: "keep" });
  const bm = await edgeBookmark("1", "gone", "https://q.example/gone");
  await eng.store.recordSynced(bm.id, "5151", { url: "https://q.example/gone" });
  await eng.store.rewritePairRecords((stored) => ({
    records: stored.records,
    migrationPartial: true,
    result: null,
  }));
  // Export fails so migration cannot complete during this reconcile.
  mock.exportRaindropsCsv = async () => {
    throw new Error("export 503");
  };
  await eng.reconcile.reconcile({ force: true });
  assert.equal((await jobsOfKind(eng, "delete-edge")).length, 0);
});

test("v1 backup dropped after the next completed finish", async () => {
  const { eng, mock, root } = await setupEngine();
  const item = mock._seedRich(root._id, { link: "https://v.example/", title: "v" });
  const bm = await edgeBookmark("1", "v", "https://v.example/");
  await seedV1({ [bm.id]: String(item._id) });
  await eng.store.ensurePairsMigrated();
  assert.ok(storage.get("pairsV1Backup"));
  await eng.reconcile.reconcile({ force: true });
  assert.equal(storage.has("pairsV1Backup"), false, "backup gone after a completed finish");
  assert.equal((await eng.store.getPairs()).byBookmark[bm.id], String(item._id));
});

test("Match existing skips bookmarks in excluded folders", async () => {
  const { eng, mock, root } = await setupEngine();
  const { POLICY } = eng.constants;
  const priv = await edgeFolder("2", "Private");
  await eng.store.setOverride(priv.id, POLICY.EXCLUDE, "Other favorites/Private");
  const hidden = await edgeBookmark(priv.id, "hidden", "https://e.example/hidden");
  const shown = await edgeBookmark("1", "shown", "https://e.example/shown");
  mock._seedRich(root._id, { link: "https://e.example/hidden", title: "hidden" });
  mock._seedRich(root._id, { link: "https://e.example/shown", title: "shown" });

  const plan = await eng.matchExisting.planMatchExisting();
  const matchedIds = plan.matched.map((m) => m.bookmarkId);
  assert.ok(matchedIds.includes(shown.id), "in-scope bookmark matched");
  assert.ok(!matchedIds.includes(hidden.id), "excluded-folder bookmark not matched");
});

test("Match existing treats a pair held by an excluded-folder bookmark as a conflict", async () => {
  const { eng, mock, root } = await setupEngine();
  const { POLICY } = eng.constants;
  const priv = await edgeFolder("2", "Private");
  await eng.store.setOverride(priv.id, POLICY.EXCLUDE, "Other favorites/Private");
  const url = "https://e.example/shared";
  const held = await edgeBookmark(priv.id, "held", url);
  const other = await edgeBookmark("1", "other", url);
  const item = mock._seedRich(root._id, { link: url, title: "shared" });
  await eng.store.recordSynced(held.id, String(item._id), { url });

  const plan = await eng.matchExisting.planMatchExisting();
  assert.ok(
    !plan.matched.some((m) => m.bookmarkId === other.id),
    "live out-of-scope holder blocks the claim"
  );
  assert.equal(plan.conflicts, 1);
});

test("Match existing claims a raindrop whose pair id now holds another bookmark", async () => {
  const { eng, mock, root } = await setupEngine();
  const url = "https://e.example/reused";
  const item = mock._seedRich(root._id, { link: url, title: "reused" });
  // Renumber: the pair's old id now belongs to an unrelated bookmark.
  const reused = await edgeBookmark("1", "unrelated", "https://unrelated.example/");
  await eng.store.recordSynced(reused.id, String(item._id), { url });
  const bm = await edgeBookmark("1", "reused", url);

  const plan = await eng.matchExisting.planMatchExisting();
  assert.equal(plan.conflicts, 0, "reused id is not a live holder");
  assert.equal(plan.matched.find((m) => m.bookmarkId === bm.id)?.raindropId, String(item._id));
  await eng.matchExisting.applyMatchExisting(plan.matched);
  assert.equal(await eng.store.getRaindropId(bm.id), String(item._id));
});

test("Repair prunes a pair whose id now holds another bookmark", async () => {
  const { eng } = await setupEngine();
  const plan = eng.repairPairs.planRepairFromInputs(
    "id,url\n7,https://b.example/page\n",
    [{ id: "12", url: "https://unrelated.example/" }],
    {
      records: {
        7: eng.store.makePairRecord("7", { bookmarkId: "12", url: "https://b.example/page" }),
      },
    },
    {}
  );
  assert.equal(plan.keptPairs["12"], undefined, "reused id is not kept");
  assert.equal(plan.pruneEdgeDead, 1);
});

/**
 * Two bookmarks under the bar; only `a` has a raindrop. Renumbering in reverse
 * from a's id hands a's old id to `b`, as Edge does after a checksum failure
 * between a dry-run and its apply.
 */
async function renumberAfterPlanSetup() {
  const engine = await setupEngine();
  const { mock, root } = engine;
  const a = await edgeBookmark("1", "a", "https://plan.example/a");
  const b = await edgeBookmark("1", "b", "https://plan.example/b");
  const item = mock._seedRich(root._id, { link: a.url, title: "a" });
  const renumber = () => {
    const map = renumberBookmarks({ start: Number(a.id), reverse: true });
    assert.equal(map.get(b.id), a.id, "b now holds a's old id");
    return map;
  };
  return { ...engine, a, b, rid: String(item._id), renumber };
}

test("Match apply skips a row whose bookmark id was renumbered onto another bookmark", async () => {
  const { eng, a, rid, renumber } = await renumberAfterPlanSetup();
  const plan = await eng.matchExisting.planMatchExisting();
  const row = plan.matched.find((m) => m.bookmarkId === a.id);
  assert.equal(row?.raindropId, rid);
  assert.equal(row.url, a.url, "plan row carries the bookmark's url");
  assert.equal(row.dateAdded, a.dateAdded, "plan row carries the bookmark's dateAdded");

  const map = renumber();
  const res = await eng.matchExisting.applyMatchExisting(plan.matched, {
    liveRaindropIds: plan.raindropIds,
  });
  assert.equal(res.paired, 0, "a's old id now names b: nothing paired");
  assert.equal(await eng.store.getRaindropId(a.id), null, "b not paired to a's raindrop");

  const again = await eng.matchExisting.planMatchExisting();
  await eng.matchExisting.applyMatchExisting(again.matched, { liveRaindropIds: again.raindropIds });
  assert.equal(await eng.store.getRaindropId(map.get(a.id)), rid, "a re-matched at its new id");
});

test("Repair apply skips a matched row whose bookmark id was renumbered", async () => {
  const { eng, a, rid, renumber } = await renumberAfterPlanSetup();
  const plan = await eng.repairPairs.planRepairPairs();
  assert.equal(plan.matched.find((m) => m.bookmarkId === a.id)?.raindropId, rid);

  renumber();
  const res = await eng.repairPairs.applyRepairPairs(plan);
  assert.ok(res.ok);
  assert.equal(res.pairs, 0);
  assert.equal(await eng.store.getRaindropId(a.id), null, "b not paired to a's raindrop");
});

test("Repair apply drops a kept pair whose bookmark id was renumbered", async () => {
  const { eng, a, rid, renumber } = await renumberAfterPlanSetup();
  await eng.store.recordSynced(a.id, rid, { url: a.url, dateAdded: a.dateAdded });
  const plan = await eng.repairPairs.planRepairPairs();
  assert.equal(plan.keptPairs[a.id], rid, "dry-run keeps a's pair");

  renumber();
  const res = await eng.repairPairs.applyRepairPairs(plan);
  assert.ok(res.ok);
  assert.equal(await eng.store.getRaindropId(a.id), null, "pair not kept on b at a's old id");
});

test("mergeRepairPlan keeps post-plan pairs on ids outside plannedLive", async () => {
  const { eng } = await setupEngine();
  const plan = {
    pairsSnapshot: { 10: "100" },
    keptPairs: { 10: "100", 11: "101" },
    matched: [{ bookmarkId: "12", raindropId: "102" }],
  };
  // 11 and 12 no longer name the planned bookmarks; 13 was paired after the plan.
  const { byBookmark } = eng.repairPairs.mergeRepairPlan(
    plan,
    { 10: "100", 13: "103" },
    new Set(["10", "11", "12", "13"]),
    new Set(["10"])
  );
  assert.deepEqual(byBookmark, { 10: "100", 13: "103" });
});

test("mergeRepairPlan does not let a kept pair take a raindrop claimed after the plan", async () => {
  const { eng } = await setupEngine();
  const plan = {
    pairsSnapshot: { 10: "100", 11: "101" },
    keptPairs: { 10: "100", 11: "101" },
    matched: [],
  };
  // After the dry-run, raindrop 101 was re-paired from bookmark 11 to bookmark 20.
  const { byBookmark, result } = eng.repairPairs.mergeRepairPlan(
    plan,
    { 10: "100", 11: "101", 20: "101" },
    new Set(["10", "11", "20"])
  );
  assert.deepEqual(byBookmark, { 10: "100", 20: "101" });
  assert.equal(result.kept, 1);
});

test("Repair apply accepts a shrunk export as the new presence baseline", async () => {
  const { eng, mock } = await setupEngine();
  const csv = (n) =>
    "id,title,url\n" +
    Array.from({ length: n }, (_, i) => `${i + 1},t,https://r.example/${i}`).join("\n");
  mock.exportRaindropsCsv = async () => csv(100);
  await warmPresence(eng);
  mock.exportRaindropsCsv = async () => csv(10); // the user really deleted 90
  await warmPresence(eng);
  assert.equal((await eng.presence.loadPresence()).complete, false, "shrink is suspect");

  const plan = await eng.repairPairs.planRepairPairs();
  assert.equal((await eng.presence.loadPresence()).complete, false, "dry-run accepts nothing");
  const res = await eng.repairPairs.applyRepairPairs(plan);
  assert.ok(res.ok);
  const snap = await eng.presence.loadPresence();
  assert.equal(snap.complete, true, "apply accepts the export the user reviewed");
  assert.equal(snap.lastCompleteCount, 10);
});

test("upload jobs carry the node's dateAdded; a later event at the id replaces it", async () => {
  const { eng } = await setupEngine({ config: { syncMode: "one-way" } });
  const bm = await edgeBookmark("1", "d", "https://d.example/");
  await eng.queue.enqueue(bm.id, { reason: "change", dateAdded: bm.dateAdded });
  assert.equal((await eng.queue.list())[0].dateAdded, bm.dateAdded);
  await eng.queue.enqueue(bm.id, { reason: "change", dateAdded: bm.dateAdded + 5 });
  assert.equal((await eng.queue.list())[0].dateAdded, bm.dateAdded + 5);
});

test("applyMatchExisting persists a batch in a single pairs write and skips no-op writes", async () => {
  const { eng } = await setupEngine();
  const { KEY } = eng.constants;
  await eng.store.ensurePairsMigrated();

  const bms = [];
  for (let i = 0; i < 25; i++) {
    bms.push(await edgeBookmark("1", `batch-${i}`, `https://batch.example/${i}`));
  }
  // Seed a ghost forward link on bms[0] and an existing collectionId on target raindrop "2000".
  await eng.store.recordSynced(bms[0].id, "ghost-1", { url: bms[0].url });
  await eng.store.recordSynced("dead-bm", "2000", {
    url: bms[0].url,
    collectionId: "777",
  });

  const matched = bms.map((bm, i) => ({
    bookmarkId: bm.id,
    raindropId: String(2000 + i),
    replacesRid: i === 0 ? "ghost-1" : null,
  }));
  // Add a duplicate and a missing bookmark to exercise in-batch dedupe/filtering.
  matched.push({ bookmarkId: bms[1].id, raindropId: "2001", replacesRid: null });
  matched.push({ bookmarkId: "nonexistent-bm", raindropId: "9999", replacesRid: null });

  const origSet = chrome.storage.local.set;
  let pairsWrites = 0;
  chrome.storage.local.set = async (obj) => {
    if (obj && KEY.PAIRS in obj) pairsWrites++;
    return origSet(obj);
  };
  try {
    const res = await eng.matchExisting.applyMatchExisting(matched, {
      liveRaindropIds: bms.map((_, i) => String(2000 + i)),
    });
    assert.equal(res.ok, true);
    assert.equal(res.paired, 25);
    assert.equal(pairsWrites, 1, "entire batch writes KEY.PAIRS once");

    const rec0 = await eng.store.getPairRecord("2000");
    assert.equal(rec0?.bookmarkId, bms[0].id);
    assert.equal(rec0?.collectionId, "777", "preserves existing raindrop collectionId");
    assert.equal(rec0?.dateAdded, bms[0].dateAdded);
    assert.equal(await eng.store.getPairRecord("ghost-1"), null, "replaced ghost record dropped");

    // Re-applying the same plan matches nothing and must not write KEY.PAIRS.
    pairsWrites = 0;
    const noop = await eng.matchExisting.applyMatchExisting(matched, {
      liveRaindropIds: bms.map((_, i) => String(2000 + i)),
    });
    assert.equal(noop.ok, true);
    assert.equal(noop.paired, 0);
    assert.equal(pairsWrites, 0, "no-op apply skips KEY.PAIRS write");
  } finally {
    chrome.storage.local.set = origSet;
  }
});

test("bulk-import prompt counts upload and pull-create jobs, not deletes or updates", async () => {
  const { eng } = await setupEngine();
  const { JOB, KEY, QUEUE_BULK_PENDING_THRESHOLD } = eng.constants;
  const { getBulkPrompt, BULK_PROMPT_IDLE, BULK_PROMPT_NEEDS_CHOICE } = eng.queueBulkPrompt;

  // Enqueue >= threshold delete/update jobs: Match cannot shrink them, so prompt stays idle.
  const jobs = [];
  for (let i = 0; i < 70; i++) {
    jobs.push({
      id: `dr-${i}`,
      kind: JOB.DELETE_RAINDROP,
      raindropId: String(i),
      bookmarkId: `b${i}`,
    });
  }
  for (let i = 0; i < 60; i++) {
    jobs.push({
      id: `de-${i}`,
      kind: JOB.DELETE_EDGE,
      raindropId: String(100 + i),
      bookmarkId: `e${i}`,
    });
  }
  for (let i = 0; i < 40; i++) {
    jobs.push({
      id: `pu-${i}`,
      kind: JOB.PULL_UPDATE,
      raindropId: String(200 + i),
      bookmarkId: `u${i}`,
    });
  }
  await chrome.storage.local.set({ [KEY.QUEUE]: jobs });
  // Trigger enqueue mutation path as well.
  await eng.queue.enqueueJob({
    id: "pu-extra",
    kind: JOB.PULL_UPDATE,
    raindropId: "999",
    bookmarkId: "u999",
  });

  assert.ok((await eng.queue.size()) > QUEUE_BULK_PENDING_THRESHOLD);
  assert.equal(await eng.queue.bulkImportSize(), 0);
  assert.equal(
    (await getBulkPrompt()).status,
    BULK_PROMPT_IDLE,
    "deletes/updates do not arm bulk prompt"
  );

  // A stale needs_choice left from an older build clears once drain sees 0 import jobs.
  await chrome.storage.local.set({
    [KEY.BULK_PROMPT]: { status: BULK_PROMPT_NEEDS_CHOICE, snoozedBelow: null },
  });
  await eng.sync.drain();
  assert.equal(
    (await getBulkPrompt()).status,
    BULK_PROMPT_IDLE,
    "stale needs_choice clears on drain"
  );

  // Enqueueing >= threshold pull-create jobs still arms needs_choice.
  await eng.queue.clear();
  const pullCreates = Array.from({ length: QUEUE_BULK_PENDING_THRESHOLD - 1 }, (_, i) => ({
    id: `pc-${i}`,
    kind: JOB.PULL_CREATE,
    raindropId: String(i),
    attempts: 0,
    nextAttemptAt: 0,
  }));
  await chrome.storage.local.set({ [KEY.QUEUE]: pullCreates });
  await eng.queue.enqueueJob({ id: "pc-last", kind: JOB.PULL_CREATE, raindropId: "last" });
  assert.equal(await eng.queue.bulkImportSize(), QUEUE_BULK_PENDING_THRESHOLD);
  assert.equal(
    (await getBulkPrompt()).status,
    BULK_PROMPT_NEEDS_CHOICE,
    "pull-create spike arms prompt"
  );
});
