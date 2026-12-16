// Renumber invariant (AGENTS.md: an Edge id is a cache, not a key).
//
// Sync a small tree, let Chromium reassign every id, then fire one event at a
// bookmark T that now holds another pair's old id — before any reconcile has
// rebound the pairs. Whatever the event, only T and T's own raindrop may
// change: every other bookmark and raindrop stays exactly as it was, and no
// duplicate raindrop appears. Each new event path gets covered by adding one
// row to EVENTS.

import assert from "node:assert/strict";
import { test } from "vitest";
import {
  setupEngine,
  edgeBookmark,
  edgeFolder,
  bookmarks,
  renumberBookmarks,
} from "./helpers/engine.mjs";

/** Six synced bookmarks in two folders and the bar root, then a renumber. */
async function syncedThenRenumbered() {
  const ctx = await setupEngine();
  const { eng } = ctx;
  const f1 = await edgeFolder("1", "F1");
  const f2 = await edgeFolder("1", "F2");
  const made = [
    await edgeBookmark(f1.id, "one", "https://rn.example/1"),
    await edgeBookmark(f1.id, "two", "https://rn.example/2"),
    await edgeBookmark(f1.id, "three", "https://rn.example/3"),
    await edgeBookmark(f2.id, "four", "https://rn.example/4"),
    await edgeBookmark(f2.id, "five", "https://rn.example/5"),
    await edgeBookmark("1", "six", "https://rn.example/6"),
  ];
  for (const bm of made) await eng.queue.enqueue(bm.id, { dateAdded: bm.dateAdded });
  await eng.sync.drain();

  /** dateAdded → that bookmark's own raindrop id (recorded before the renumber). */
  const ridByDate = new Map();
  for (const bm of made) ridByDate.set(bm.dateAdded, await eng.store.getRaindropId(bm.id));

  renumberBookmarks({ start: Number(f1.id), reverse: true });

  // T: a bookmark whose new id is some *other* pair's recorded id.
  const pairs = await eng.store.getPairs();
  const target = [...bookmarks.values()].find((n) => {
    if (!n.url) return false;
    const rid = pairs.byBookmark[n.id];
    return rid != null && rid !== ridByDate.get(n.dateAdded);
  });
  assert.ok(target, "the renumber left a bookmark on another pair's id");
  const folderOf = (title) => [...bookmarks.values()].find((n) => !n.url && n.title === title);
  return {
    ...ctx,
    ridByDate,
    target: { ...target },
    ridT: ridByDate.get(target.dateAdded),
    f1: folderOf("F1"),
    f2: folderOf("F2"),
  };
}

/** Live raindrops (id → link/title/collection) and Edge URL bookmarks (dateAdded → url/title/parent). */
function snapshot(mock) {
  const raindrops = new Map(
    [...mock._raindrops.values()].map((r) => [
      String(r._id),
      JSON.stringify([r.link, r.title, r.collection?.$id]),
    ])
  );
  const edge = new Map(
    [...bookmarks.values()]
      .filter((n) => n.url)
      .map((n) => {
        const parent = bookmarks.get(n.parentId);
        return [n.dateAdded, JSON.stringify([n.url, n.title, parent?.title])];
      })
  );
  return { raindrops, edge };
}

/** onRemoved for `id` with Chromium's recursive node payload. */
async function removeWithPayload(eng, id) {
  const [node] = await chrome.bookmarks.getSubTree(id);
  const drop = (n) => {
    for (const c of n.children ?? []) drop(c);
    bookmarks.delete(String(n.id));
  };
  drop(node);
  await eng.sync.handleBookmarkRemoved(id, { parentId: node.parentId, node });
}

/** Raindrop-side change, then the reconcile that notices it. */
async function reconcileAfter(eng) {
  await eng.reconcile.reconcile({ force: true });
}

/**
 * Each event acts on T (or its folder) and names what may change beyond T:
 * `alsoDates` (other bookmarks, by dateAdded) and whether one new raindrop
 * may appear.
 */
const EVENTS = [
  {
    name: "Edge create elsewhere",
    run: async ({ eng, f1 }) => {
      const n = await edgeBookmark(f1.id, "new", "https://rn.example/new");
      await eng.sync.handleBookmarkCreated(n.id, n);
    },
    newRaindrop: true,
  },
  {
    name: "Edge title edit on T",
    run: async ({ eng, target }) => {
      await chrome.bookmarks.update(target.id, { title: "T edited" });
      await eng.sync.handleBookmarkChanged(target.id, { title: "T edited" });
    },
  },
  {
    name: "Edge URL edit on T",
    run: async ({ eng, target }) => {
      await chrome.bookmarks.update(target.id, { url: "https://rn.example/t-edited" });
      await eng.sync.handleBookmarkChanged(target.id, { url: "https://rn.example/t-edited" });
    },
  },
  {
    name: "Edge move of T",
    run: async ({ eng, target, f1, f2 }) => {
      const to = target.parentId === f2.id ? f1.id : f2.id;
      await chrome.bookmarks.move(target.id, { parentId: to });
      await eng.sync.handleBookmarkMoved(target.id, { oldParentId: target.parentId, parentId: to });
    },
  },
  {
    name: "Edge remove of T",
    run: async ({ eng, target }) => removeWithPayload(eng, target.id),
  },
  {
    name: "Edge remove of T's folder",
    run: async ({ eng, target }) => removeWithPayload(eng, target.parentId),
    // Siblings removed with the folder may lose their raindrops too.
    alsoDates: ({ target }) =>
      [...bookmarks.values()]
        .filter((n) => n.url && n.parentId === target.parentId)
        .map((n) => n.dateAdded),
  },
  {
    name: "Raindrop title edit on T's raindrop",
    run: async ({ eng, mock, ridT }) => {
      mock._raindrops.get(Number(ridT)).title = "T edited in Raindrop";
      await reconcileAfter(eng);
    },
  },
  {
    name: "Raindrop Trash of T's raindrop",
    run: async ({ eng, mock, ridT }) => {
      await mock.deleteRaindrop(ridT);
      await reconcileAfter(eng);
    },
  },
  {
    name: "Raindrop permanent delete of T's raindrop (absence)",
    run: async ({ eng, mock, ridT }) => {
      mock._raindrops.delete(Number(ridT));
      await reconcileAfter(eng);
    },
  },
];

for (const ev of EVENTS) {
  test(`after a renumber, ${ev.name} changes nothing but T`, async () => {
    const ctx = await syncedThenRenumbered();
    const { eng, mock, ridByDate, target, ridT } = ctx;
    const allowedDates = new Set([target.dateAdded, ...(ev.alsoDates?.(ctx) ?? [])]);
    const allowedRids = new Set([...allowedDates].map((d) => ridByDate.get(d)));
    allowedRids.add(ridT);
    const before = snapshot(mock);

    await ev.run(ctx);
    await eng.sync.drain();

    const after = snapshot(mock);
    for (const [rid, was] of before.raindrops) {
      if (allowedRids.has(rid)) continue;
      assert.equal(after.raindrops.get(rid), was, `raindrop ${rid} untouched`);
    }
    for (const [date, was] of before.edge) {
      if (allowedDates.has(date)) continue;
      assert.equal(after.edge.get(date), was, `bookmark dateAdded=${date} untouched`);
    }
    const added = [...after.raindrops.keys()].filter((rid) => !before.raindrops.has(rid));
    assert.ok(
      added.length <= (ev.newRaindrop ? 1 : 0),
      `no duplicate raindrops (new: ${added.join(", ") || "none"})`
    );
  });
}
