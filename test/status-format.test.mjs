// Shared status strings for Options + popup: halt-banner precedence, rate-limit
// wording, and the Match / Repair dry-run summaries.

import assert from "node:assert/strict";
import { test } from "vitest";
import {
  fmtDateTime,
  fmtTime,
  formatHaltBanner,
  formatMatchPlanSummary,
  formatRepairPlanSummary,
  rateLimitedMessage,
  repairPlanIsNoop,
  actingBannerShowing,
  canOfferRepair,
  repairBlocker,
  statusSummary,
} from "../src/lib/status-format.js";

const NOW = Date.now();
const LATER = NOW + 60_000;
const at = (ms) => new Date(ms).toLocaleTimeString();

test("fmtTime / fmtDateTime fall back when there is no timestamp", () => {
  assert.equal(fmtTime(null), "—");
  assert.equal(fmtTime(0, "later"), "later");
  assert.equal(fmtTime(LATER), at(LATER));
  assert.equal(fmtDateTime(undefined), "—");
  assert.equal(fmtDateTime(LATER), new Date(LATER).toLocaleString());
});

test("rateLimitedMessage names the resume time or ends with the hint", () => {
  assert.equal(rateLimitedMessage(LATER), `Paused for Raindrop rate limits until ${at(LATER)}.`);
  assert.equal(
    rateLimitedMessage(),
    "Paused for Raindrop rate limits — wait a minute, then try again."
  );
  assert.equal(
    rateLimitedMessage(null, "try Refresh shortly."),
    "Paused for Raindrop rate limits — try Refresh shortly."
  );
});

test("halt banner: nothing to show", () => {
  assert.equal(formatHaltBanner(null), null);
  assert.equal(formatHaltBanner({}, { compact: true }), null);
  // lastError alone (no halt, not storage) is not a banner.
  assert.equal(formatHaltBanner({ lastError: "boom" }), null);
  // Expired rate-limit window is ignored.
  assert.equal(formatHaltBanner({ rateLimitedUntil: NOW - 1 }, { now: NOW }), null);
});

test("halt banner: rate-limit pause wins over everything", () => {
  const status = {
    rateLimitedUntil: LATER,
    lastError: "Storage write failed: quota",
    deletionsHalted: true,
    lastThrottle: "wake_cap",
  };
  assert.equal(
    formatHaltBanner(status, { now: NOW }),
    `Paused for Raindrop API rate limits until ${at(LATER)}. Sync resumes automatically.`
  );
  assert.equal(
    formatHaltBanner(status, { compact: true, now: NOW }),
    `Raindrop rate-limit pause until ${at(LATER)}`
  );
});

test("halt banner: storage write failure beats deletions halted, on both pages", () => {
  const status = { lastError: "Storage write failed: quota", deletionsHalted: true };
  assert.equal(formatHaltBanner(status), "Storage write failed: quota");
  assert.equal(formatHaltBanner(status, { compact: true }), "Storage write failed: quota");
  // Popup used to drop this when deletions were not halted.
  assert.equal(
    formatHaltBanner({ lastError: "Storage write failed: x" }, { compact: true }),
    "Storage write failed: x"
  );
});

test("halt banner: deletions halted wording per page, beats self-cap", () => {
  const status = { deletionsHalted: true, lastError: "too many", lastThrottle: "wake_cap" };
  assert.equal(
    formatHaltBanner(status),
    "Deletions halted: too many. Jobs are kept and will retry once resolved."
  );
  assert.equal(formatHaltBanner(status, { compact: true }), "too many");
  // Halted without an error message is not a banner.
  assert.equal(formatHaltBanner({ deletionsHalted: true }), null);
});

test("halt banner: self-cap notice only in compact mode", () => {
  const status = { lastThrottle: "wake_cap" };
  assert.equal(formatHaltBanner(status), null);
  assert.match(formatHaltBanner(status, { compact: true }), /soft per-wake request\/time cap/);
});

test("formatMatchPlanSummary", () => {
  const plan = {
    matched: [{}, {}],
    alreadyPaired: 5,
    ambiguous: 1,
    conflicts: 0,
    edgeOnly: 3,
    raindropOnly: 4,
    raindropCount: 11,
    edgeScanned: 10,
  };
  assert.equal(
    formatMatchPlanSummary(plan),
    "Would pair 2; already paired 5; ambiguous 1; conflicts 0; " +
      "Edge-only 3; Raindrop-only 4 (export 11, Edge 10)."
  );
  assert.match(formatMatchPlanSummary({ ...plan, matched: undefined }), /^Would pair 0;/);
});

const repairPlan = (over = {}) => ({
  pairsBefore: 10,
  keptLive: 8,
  edgeRebinds: 0,
  raindropRebinds: 0,
  matched: [],
  pruneBothDead: 0,
  pruneEdgeDead: 0,
  pruneRaindropDead: 0,
  ambiguous: 0,
  conflicts: 0,
  edgeOnly: 1,
  raindropOnly: 2,
  tombstonesAlive: [],
  tombstonesTotal: 3,
  queuedDeletes: 4,
  ...over,
});

test("formatRepairPlanSummary", () => {
  const plan = repairPlan({
    edgeRebinds: 2,
    raindropRebinds: undefined,
    matched: [{}],
    pruneEdgeDead: 1,
    pruneBothDead: 2,
    tombstonesAlive: ["x"],
  });
  assert.equal(
    formatRepairPlanSummary(plan),
    "Pairs now 10: keep 8 live, rebind 2 Edge id(s) and 0 Raindrop id(s), match 1 by URL, " +
      "prune 3 dead (1 Edge id gone, 0 raindrop gone, 2 both). Ambiguous 0, conflicts 0, " +
      "Edge-only 1, Raindrop-only 2. Clear 1 of 3 tombstone(s) (raindrop alive), " +
      "drop 4 queued delete(s)."
  );
});

test("repairPlanIsNoop: any match, rebind, prune or live tombstone is work", () => {
  // Queued deletes alone do not make a repair worth applying.
  assert.equal(repairPlanIsNoop(repairPlan()), true);
  assert.equal(repairPlanIsNoop(repairPlan({ matched: [{}] })), false);
  assert.equal(repairPlanIsNoop(repairPlan({ raindropRebinds: 1 })), false);
  assert.equal(repairPlanIsNoop(repairPlan({ pruneRaindropDead: 1 })), false);
  assert.equal(repairPlanIsNoop(repairPlan({ tombstonesAlive: ["x"] })), false);
  const shrink = repairPlan({ presenceShrink: { count: 10, lastCompleteCount: 100 } });
  assert.equal(repairPlanIsNoop(shrink), false, "accepting a shrunk export is work");
  assert.match(formatRepairPlanSummary(shrink), /accepts 10 as the new count/);
});

const HEALTHY = {
  pairs: 10,
  liveLive: 10,
  staleEdgeId: 0,
  staleRaindropId: 0,
  snapshotAt: 1,
};
const bi = (over = {}) => ({
  syncMode: "bidirectional",
  pending: 0,
  deadLetter: 0,
  pairHealth: HEALTHY,
  ...over,
});

test("statusSummary: healthy install is in sync with no action", () => {
  assert.deepEqual(statusSummary(bi()), {
    tone: "ok",
    title: "Everything is in sync",
    detail: "Nothing for you to do.",
    action: null,
  });
});

test("statusSummary: failed jobs beat stale pairs", () => {
  const s = statusSummary(
    bi({ deadLetter: 2, pairHealth: { ...HEALTHY, liveLive: 7, staleEdgeId: 3 } })
  );
  assert.equal(s.title, "2 changes failed to sync");
  assert.equal(s.action, "retry");
  assert.equal(s.tone, "warn");
});

test("statusSummary: stale Edge ids offer repair, counted by Edge id", () => {
  const s = statusSummary(bi({ pairHealth: { ...HEALTHY, liveLive: 8, staleEdgeId: 2 } }));
  assert.equal(s.title, "2 links need repair");
  assert.equal(s.action, "repair");
  const one = statusSummary(bi({ pairHealth: { ...HEALTHY, liveLive: 9, staleEdgeId: 1 } }));
  assert.equal(one.title, "1 link needs repair");
});

test("statusSummary: Repair waits while any raindrop is missing, even with an empty queue", () => {
  // Repair prunes every raindrop-missing pair: a delete awaiting its
  // confirming export would be undone.
  const s = statusSummary(
    bi({ pairHealth: { ...HEALTHY, liveLive: 7, staleEdgeId: 2, staleRaindropId: 1 } })
  );
  assert.equal(s.title, "Repair is waiting on missing raindrops");
  assert.equal(s.action, null);
  assert.match(
    s.detail,
    /^2 links need repair\. Repair is offered once no raindrop is missing.*If it stays, check Delete settings/
  );
});

test("statusSummary: a raindrop missing from the export is a delete in progress, not a repair", () => {
  const s = statusSummary(bi({ pairHealth: { ...HEALTHY, liveLive: 8, staleRaindropId: 2 } }));
  assert.equal(s.title, "Everything is in sync");
  assert.equal(s.action, null);
});

test("statusSummary: no export yet offers a check; stale Edge ids wait for it", () => {
  const none = statusSummary(bi({ pairHealth: null }));
  assert.equal(none.title, "Waiting for the first Raindrop export");
  assert.equal(none.action, "check");
  const noSnap = { ...HEALTHY, liveLive: null, staleRaindropId: null, snapshotAt: null };
  assert.equal(statusSummary(bi({ pairHealth: noSnap })).action, "check");
  const staleNoSnap = statusSummary(bi({ pairHealth: { ...noSnap, staleEdgeId: 4 } }));
  assert.equal(staleNoSnap.title, "Waiting for the first Raindrop export");
  assert.equal(
    staleNoSnap.action,
    "check",
    "Repair waits until an export shows no missing raindrop"
  );
});

test("statusSummary: waiting changes come before repair, which is held until the queue is empty", () => {
  assert.equal(statusSummary(bi({ pending: 1 })).title, "Syncing 1 change");
  const stale = { ...HEALTHY, liveLive: 8, staleEdgeId: 2 };
  const s = statusSummary(bi({ pending: 3, pairHealth: stale }));
  assert.equal(s.title, "Syncing 3 changes");
  assert.equal(s.action, null, "no Repair while deletes may be queued");
  assert.match(s.detail, /2 links also need repair\. Repair is offered once the queue is empty/);
  assert.equal(statusSummary(bi({ pending: 0, pairHealth: stale })).action, "repair");
});

test("canOfferRepair: bidirectional, stale Edge ids, empty queue", () => {
  const stale = { ...HEALTHY, liveLive: 8, staleEdgeId: 2 };
  assert.equal(canOfferRepair(bi({ pairHealth: stale })), true);
  assert.equal(canOfferRepair(bi({ pairHealth: stale, pending: 1 })), false);
  assert.equal(
    canOfferRepair(bi({ pairHealth: { ...HEALTHY, liveLive: 8, staleRaindropId: 2 } })),
    false
  );
  assert.equal(canOfferRepair({ ...bi({ pairHealth: stale }), syncMode: "one-way" }), false);
  assert.equal(
    canOfferRepair(bi({ pairHealth: { ...stale, staleRaindropId: 1 } })),
    false,
    "a missing raindrop blocks Repair"
  );
  assert.equal(canOfferRepair(null), false);
});

test("repairBlocker names why Repair waits", () => {
  const stale = { ...HEALTHY, liveLive: 8, staleEdgeId: 2 };
  assert.equal(repairBlocker(bi({ pairHealth: stale })), null);
  assert.equal(repairBlocker(bi({ pairHealth: { ...stale, staleRaindropId: null } })), "no_export");
  assert.equal(
    repairBlocker(bi({ pairHealth: { ...stale, staleRaindropId: 3 } })),
    "raindrop_deletes"
  );
  assert.equal(repairBlocker(bi({ pairHealth: stale, pending: 2 })), "queue");
});

test("statusSummary: one-way skips the export and repair states", () => {
  const oneWay = { syncMode: "one-way", pending: 0, deadLetter: 0, pairHealth: null };
  assert.equal(statusSummary(oneWay).title, "Everything is in sync");
  const staleOneWay = { ...oneWay, pairHealth: { ...HEALTHY, liveLive: 1, staleEdgeId: 9 } };
  assert.equal(statusSummary(staleOneWay).title, "Everything is in sync");
});

test("statusSummary: hidden while any acting banner shows", () => {
  const halted = bi({ status: { rateLimitedUntil: LATER } });
  const breaker = bi({ deleteBreaker: { tripped: true } });
  const bulk = bi({ bulkPrompt: { status: "needs_choice" } });
  for (const resp of [halted, breaker, bulk, { ...breaker, deadLetter: 3 }]) {
    assert.equal(actingBannerShowing(resp, NOW), true);
    assert.equal(statusSummary(resp, { now: NOW }), null);
  }
  assert.equal(actingBannerShowing(bi({ bulkPrompt: { status: "snoozed" } }), NOW), false);
  assert.equal(actingBannerShowing(bi({ status: { rateLimitedUntil: NOW - 1 } }), NOW), false);
  assert.equal(statusSummary(null), null);
});
