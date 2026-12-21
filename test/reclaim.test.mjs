// Reclaim on every create (design D6; memo invariant 2): an unpaired upload
// binds to an existing raindrop with its URL instead of forking a copy.

import assert from "node:assert/strict";
import { test } from "vitest";
import { setupEngine, edgeBookmark, edgeFolder, warmPresence } from "./helpers/engine.mjs";
import {
  PRESENCE_STALE_MS,
  RAINDROP_LIST_PER_PAGE,
  SEARCH_FALLBACK_MAX_PAGES,
} from "../src/lib/constants.js";

test("invariant 2: plain create with an existing URL binds instead of forking", async () => {
  const { eng, mock, root } = await setupEngine();
  const existing = mock._seedRich(root._id, {
    link: "https://r.example/page",
    title: "old title",
    tags: ["keep"],
  });
  await warmPresence(eng);

  const folder = await edgeFolder("1", "Reading");
  const bm = await edgeBookmark(folder.id, "new title", "https://r.example/page/");
  const creates = mock._calls.createRaindrop;
  const searches = mock._calls.searchRaindrops;
  await eng.sync.handleBookmarkCreated(bm.id, bm); // live onCreated → enqueue + drain

  assert.equal(mock._calls.createRaindrop, creates, "no Raindrop create");
  assert.equal(mock._calls.searchRaindrops, searches, "fresh snapshot answers; no search");
  assert.equal(await eng.store.getRaindropId(bm.id), String(existing._id), "paired to existing");
  const item = mock._raindrops.get(existing._id);
  assert.notEqual(item.collection.$id, root._id, "placement updated to the bookmark's folder");
  assert.equal(item.title, "new title", "Edge-owned title pushed");
  assert.deepEqual(item.tags, ["keep"], "Raindrop-owned fields untouched");
});

test("a raindrop this engine paired after the snapshot still reclaims (Import twice)", async () => {
  const { eng, mock } = await setupEngine();
  await warmPresence(eng);
  const a = await edgeBookmark("1", "a", "https://twice.example/");
  await eng.queue.enqueue(a.id);
  await eng.sync.drain();
  const rid = await eng.store.getRaindropId(a.id);
  assert.ok(rid);

  // Same URL moved in from elsewhere while the first copy is live: conflict
  // for a move (dropped), not a second raindrop.
  const b = await edgeBookmark("1", "b", "https://twice.example/");
  const creates = mock._calls.createRaindrop;
  await eng.queue.enqueue(b.id, { reason: "move" });
  await eng.sync.drain();
  assert.equal(mock._calls.createRaindrop, creates, "move in conflict does not create");
  assert.equal(await eng.store.getRaindropId(b.id), null, "conflict mover stays unpaired");
});

test("plain create in conflict creates: two bookmarks, two raindrops", async () => {
  const { eng, mock } = await setupEngine();
  const a = await edgeBookmark("1", "a", "https://dup.example/");
  await eng.queue.enqueue(a.id);
  await eng.sync.drain();
  const b = await edgeBookmark("2", "b", "https://dup.example/");
  const creates = mock._calls.createRaindrop;
  await eng.queue.enqueue(b.id);
  await eng.sync.drain();
  assert.equal(mock._calls.createRaindrop, creates + 1);
  assert.notEqual(await eng.store.getRaindropId(a.id), await eng.store.getRaindropId(b.id));
});

test("crash retry after createAttemptedAt still reclaims (search, since the snapshot predates it)", async () => {
  const { eng, mock, root } = await setupEngine();
  await warmPresence(eng);
  const bm = await edgeBookmark("1", "crash", "https://crash.example/");
  await eng.queue.enqueue(bm.id);
  // Previous drain POSTed, then the worker died before recordSynced.
  await eng.queue.patchJob(bm.id, { createAttemptedAt: Date.now() });
  const orphan = mock._seedRich(root._id, { link: "https://crash.example/", title: "crash" });
  const creates = mock._calls.createRaindrop;
  const searches = mock._calls.searchRaindrops;
  await eng.sync.drain();
  assert.equal(mock._calls.createRaindrop, creates, "no second create");
  assert.equal(mock._calls.searchRaindrops, searches + 1, "one search");
  assert.equal(await eng.store.getRaindropId(bm.id), String(orphan._id));
});

test("stale snapshot that cannot be refreshed falls back to exactly one search", async () => {
  const { eng, mock, root, presence } = await setupEngine();
  const existing = mock._seedRich(root._id, { link: "https://stale.example/", title: "s" });
  await warmPresence(eng);
  await forceSearchFallback(mock, presence);
  const bm = await edgeBookmark("1", "s", "https://stale.example/");
  const searches = mock._calls.searchRaindrops;
  const creates = mock._calls.createRaindrop;
  await eng.queue.enqueue(bm.id);
  await eng.sync.drain();
  assert.equal(mock._calls.searchRaindrops, searches + 1, "one searchRaindrops");
  assert.equal(mock._calls.createRaindrop, creates, "search found it; no create");
  assert.equal(await eng.store.getRaindropId(bm.id), String(existing._id));
});

/** Age the warmed snapshot past PRESENCE_STALE_MS and make exports fail. */
async function forceSearchFallback(mock, presence) {
  const snap = await presence.loadPresence();
  snap.at = Date.now() - PRESENCE_STALE_MS - 1000;
  mock.exportRaindropsCsv = async () => {
    throw new Error("export 503");
  };
}

test("search fallback pages past the first 50 full-text hits to find the exact URL", async () => {
  const { eng, mock, root, presence } = await setupEngine();
  // Oldest, so newest-first search puts it on page 1 behind 60 near-misses.
  const existing = mock._seedRich(root._id, { link: "https://deep.example/a", title: "a" });
  for (let i = 0; i < 60; i++) {
    mock._seedRich(root._id, { link: `https://deep.example/a${i}`, title: `near ${i}` });
  }
  await warmPresence(eng);
  await forceSearchFallback(mock, presence);
  const bm = await edgeBookmark("1", "a", "https://deep.example/a");
  const searches = mock._calls.searchRaindrops;
  const creates = mock._calls.createRaindrop;
  await eng.queue.enqueue(bm.id);
  await eng.sync.drain();
  assert.equal(mock._calls.searchRaindrops - searches, 2, "read page 0 and page 1");
  assert.equal(mock._calls.createRaindrop, creates, "found on page 1; no duplicate");
  assert.equal(await eng.store.getRaindropId(bm.id), String(existing._id));
});

test("search fallback that hits its page cap without a match defers instead of creating", async () => {
  const { eng, mock, root, presence } = await setupEngine();
  const hits = SEARCH_FALLBACK_MAX_PAGES * RAINDROP_LIST_PER_PAGE + 1;
  for (let i = 0; i < hits; i++) {
    mock._seedRich(root._id, { link: `https://cap.example/x${i}`, title: `near ${i}` });
  }
  await warmPresence(eng);
  await forceSearchFallback(mock, presence);
  const bm = await edgeBookmark("1", "x", "https://cap.example/x");
  const searches = mock._calls.searchRaindrops;
  const creates = mock._calls.createRaindrop;
  await eng.queue.enqueue(bm.id);
  await eng.sync.drain();
  assert.equal(mock._calls.searchRaindrops - searches, SEARCH_FALLBACK_MAX_PAGES, "stops at cap");
  assert.equal(mock._calls.createRaindrop, creates, "no create on an inconclusive search");
  const job = (await eng.queue.list()).find((j) => j.id === bm.id);
  assert.ok(job, "job kept for retry");
  assert.equal(job.attempts, 0, "an inconclusive search is a wait, not a failed attempt");
  assert.ok(job.nextAttemptAt > Date.now(), "retry scheduled");
});

test("Import refreshes the snapshot once and every upload reclaims from it", async () => {
  const { eng, mock, root } = await setupEngine();
  const urls = Array.from({ length: 6 }, (_, i) => `https://imp.example/${i}`);
  for (const url of urls) mock._seedRich(root._id, { link: url, title: url });
  for (const url of urls) await edgeBookmark("2", url, url);

  const exports = mock._calls.exportRaindropsCsv;
  const creates = mock._calls.createRaindrop;
  const searches = mock._calls.searchRaindrops;
  const result = await eng.backfill.startBackfill();
  assert.equal(result.queued, urls.length);
  await eng.sync.drainNow();
  assert.equal(mock._calls.exportRaindropsCsv - exports, 1, "one export for the whole batch");
  assert.equal(mock._calls.createRaindrop, creates, "no forks");
  assert.equal(mock._calls.searchRaindrops, searches, "no per-URL searches");
  const pairs = await eng.store.getPairs();
  assert.equal(Object.keys(pairs.records).length, urls.length);
});

test("distinct query variants do not cross-reclaim when both exist", async () => {
  const { eng, mock, root } = await setupEngine();
  const a = mock._seedRich(root._id, {
    link: "https://example.com/watch?v=A",
    title: "A",
    tags: ["a"],
  });
  const b = mock._seedRich(root._id, {
    link: "https://example.com/watch?v=B",
    title: "B",
    tags: ["b"],
  });
  await warmPresence(eng);

  const bmA = await edgeBookmark("1", "A", "https://example.com/watch?v=A");
  const bmB = await edgeBookmark("1", "B", "https://example.com/watch?v=B");
  await eng.sync.handleBookmarkCreated(bmA.id, bmA);
  await eng.sync.handleBookmarkCreated(bmB.id, bmB);

  assert.equal(await eng.store.getRaindropId(bmA.id), String(a._id));
  assert.equal(await eng.store.getRaindropId(bmB.id), String(b._id));
  assert.deepEqual(mock._raindrops.get(a._id).tags, ["a"]);
  assert.deepEqual(mock._raindrops.get(b._id).tags, ["b"]);
});

test("loose reclaim keeps the raindrop link (tracking-param tolerance)", async () => {
  const { eng, mock, root } = await setupEngine();
  const existing = mock._seedRich(root._id, {
    link: "https://track.example/page?utm=old",
    title: "old",
    tags: ["kept"],
  });
  await warmPresence(eng);

  const bm = await edgeBookmark("1", "new", "https://track.example/page?utm=new");
  await eng.sync.handleBookmarkCreated(bm.id, bm);

  assert.equal(await eng.store.getRaindropId(bm.id), String(existing._id));
  const item = mock._raindrops.get(existing._id);
  assert.equal(
    item.link,
    "https://track.example/page?utm=old",
    "link not rewritten on loose match"
  );
  assert.equal(item.title, "new");
  assert.deepEqual(item.tags, ["kept"]);
});

test("a lone raindrop with a different query is not reclaimed", async () => {
  const { eng, mock, root } = await setupEngine();
  const other = mock._seedRich(root._id, {
    link: "https://www.youtube.com/watch?v=AAA",
    title: "AAA",
    tags: ["aaa"],
  });
  await warmPresence(eng);

  const creates = mock._calls.createRaindrop;
  const bm = await edgeBookmark("1", "BBB", "https://www.youtube.com/watch?v=BBB");
  await eng.sync.handleBookmarkCreated(bm.id, bm);

  assert.equal(mock._calls.createRaindrop, creates + 1, "created its own raindrop");
  assert.notEqual(await eng.store.getRaindropId(bm.id), String(other._id));
  const item = mock._raindrops.get(other._id);
  assert.equal(item.link, "https://www.youtube.com/watch?v=AAA");
  assert.equal(item.title, "AAA");
  assert.deepEqual(item.tags, ["aaa"]);
});
