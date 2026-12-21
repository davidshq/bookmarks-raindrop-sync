// "Needs you" precedence and notify-once rule behind the toolbar badge.

import assert from "node:assert/strict";
import { test } from "vitest";
import { computeAttention, shouldNotify } from "../src/lib/attention.js";
import { setupEngine } from "./helpers/engine.mjs";

const tripped = {
  deleteBreakerTripped: true,
  deleteBreakerLimit: 123,
  deletionsHalted: true,
  heldDeletes: 559,
  lastError: "Delete circuit breaker: 123 deletes reached in 24h.",
};

test("nothing to surface when sync is healthy or only rate-limited", () => {
  assert.equal(computeAttention({ status: {} }), null);
  assert.equal(computeAttention({ status: { rateLimitedUntil: Date.now() + 60_000 } }), null);
  assert.equal(computeAttention({ status: {}, bulkPrompt: { status: "idle" } }), null);
});

test("tripped delete breaker names the held count and the limit", () => {
  const a = computeAttention({ status: tripped });
  assert.equal(a.key, "delete-breaker");
  assert.equal(a.notify, true);
  assert.match(a.message, /559 delete\(s\) are held after 123 ran in 24h/);
});

test("breaker outranks the auth reading of deletionsHalted", () => {
  assert.equal(computeAttention({ status: tripped }).key, "delete-breaker");
  const auth = computeAttention({ status: { deletionsHalted: true, lastError: "401" } });
  assert.equal(auth.key, "auth");
});

test("breaker outranks a storage failure; missing token outranks all", () => {
  const storage = { ...tripped, lastError: "Storage write failed: quota" };
  assert.equal(computeAttention({ status: storage }).key, "delete-breaker");
  const plain = computeAttention({ status: { lastError: "Storage write failed: quota" } });
  assert.equal(plain.key, "storage");
  assert.equal(plain.notify, false, "storage is badge-only");
  const none = computeAttention({ status: storage, hasToken: false });
  assert.equal(none.key, "no-token");
  assert.equal(none.notify, false);
});

test("bulk-import pause surfaces when the prompt needs a choice", () => {
  const a = computeAttention({ status: {}, bulkPrompt: { status: "needs_choice" } });
  assert.equal(a.key, "bulk-pause");
});

test("notifies once per reason and re-arms after it clears", () => {
  const a = computeAttention({ status: tripped });
  assert.equal(shouldNotify(a, null), true);
  assert.equal(shouldNotify(a, "delete-breaker"), false);
  assert.equal(shouldNotify(computeAttention({ status: {} }), "delete-breaker"), false);
  assert.equal(shouldNotify(computeAttention({ status: {}, hasToken: false }), null), false);
  assert.equal(shouldNotify(a, "bulk-pause"), true);
});

test("saving a new token clears an auth halt, but not a tripped breaker", async () => {
  const { eng } = await setupEngine();
  const { store } = eng;
  await store.setStatus({ deletionsHalted: true, lastError: "401 Unauthorized" });
  await store.setConfig({ rootName: "Bookmarks" });
  assert.equal((await store.getStatus()).deletionsHalted, true, "unrelated save keeps it");
  await store.setConfig({ token: "new-token" });
  let status = await store.getStatus();
  assert.equal(status.deletionsHalted, false);
  assert.equal(status.lastError, null);
  assert.equal(computeAttention({ status }), null, "badge clears");

  await store.tripDeleteBreaker(123);
  await store.setConfig({ token: "another-token" });
  status = await store.getStatus();
  assert.equal(status.deletionsHalted, true, "breaker halt survives a token change");
  assert.equal(computeAttention({ status }).key, "delete-breaker");
});
