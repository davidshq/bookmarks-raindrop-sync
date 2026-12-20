// Pins the fake Raindrop to real-API behaviour the engine depends on, as
// observed against the test account on 2026-12-20. If one of these needs to
// change, re-check the real API first: a fake kinder than Raindrop lets engine
// tests pass whatever the code does.

import assert from "node:assert/strict";
import { test } from "vitest";
import { makeMockRaindrop } from "./helpers/fake-raindrop.mjs";

test("lists are newest-first and capped at 50 per page; count is the total", async () => {
  const mock = makeMockRaindrop();
  const col = await mock.createCollection("c", null);
  const ids = [];
  for (let i = 0; i < 60; i++) {
    ids.push(
      (await mock.createRaindrop({ link: `https://x.example/${i}`, collectionId: col._id }))._id
    );
  }
  const page0 = await mock.listRaindrops(col._id, { page: 0, perPage: 100 });
  assert.equal(page0.items.length, 50, "perPage above 50 is clamped");
  assert.equal(page0.count, 60);
  assert.equal(page0.items[0]._id, ids.at(-1), "newest first");
  const page1 = await mock.listRaindrops(col._id, { page: 1 });
  assert.equal(page1.items.at(-1)._id, ids[0], "oldest last");
});

test("search pages like a list and can miss", async () => {
  const mock = makeMockRaindrop();
  const col = await mock.createCollection("c", null);
  const a = await mock.createRaindrop({ link: "https://s.example/a", collectionId: col._id });
  const b = await mock.createRaindrop({ link: "https://s.example/ab", collectionId: col._id });
  let res = await mock.searchRaindrops("https://s.example/a");
  assert.deepEqual(
    res.items.map((r) => r._id),
    [b._id, a._id],
    "newest-first full-text hits"
  );
  mock._searchMisses.add(a._id);
  res = await mock.searchRaindrops("https://s.example/a");
  assert.deepEqual(
    res.items.map((r) => r._id),
    [b._id]
  );
  assert.equal(mock._calls.listRaindrops, 0, "a search is one search call, not a list");
});

test("DELETE moves to Trash, a second DELETE removes for good; GET sees Trash as removed", async () => {
  const mock = makeMockRaindrop();
  const col = await mock.createCollection("c", null);
  const r = await mock.createRaindrop({ link: "https://t.example/", collectionId: col._id });
  await mock.deleteRaindrop(r._id);
  const trashed = await mock.getRaindrop(r._id);
  assert.equal(trashed.removed, true);
  assert.equal(trashed.collection.$id, -99);
  await mock.deleteRaindrop(r._id);
  assert.equal(mock._trash.has(r._id), false);
  await assert.rejects(() => mock.getRaindrop(r._id), /404/);
});
