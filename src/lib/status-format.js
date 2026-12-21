// Pure status/summary strings shared by the Options page and the popup.
// No DOM and no chrome.* calls, so Vitest can cover the wording and precedence.

import { formatLastThrottleNotice } from "./wake-budget.js";
import { SYNC_MODE } from "./constants.js";
import { pairHealthNeedsRepair } from "./pair-health.js";
import { BULK_PROMPT_NEEDS_CHOICE } from "./queue-bulk-prompt.js";

/**
 * Local time of day for a timestamp, or `fallback` when there is none.
 * @param {number|null|undefined} ms
 * @param {string} [fallback]
 */
export function fmtTime(ms, fallback = "—") {
  return ms ? new Date(ms).toLocaleTimeString() : fallback;
}

/**
 * Local date + time for a timestamp, or `fallback` when there is none.
 * @param {number|null|undefined} ms
 * @param {string} [fallback]
 */
export function fmtDateTime(ms, fallback = "—") {
  return ms ? new Date(ms).toLocaleString() : fallback;
}

/**
 * "Paused for Raindrop rate limits…" line for action status text.
 * With a resume time it names it; otherwise it ends with `hint`.
 * @param {number|null} [untilMs]
 * @param {string} [hint]
 */
export function rateLimitedMessage(untilMs, hint = "wait a minute, then try again.") {
  return untilMs
    ? `Paused for Raindrop rate limits until ${fmtTime(untilMs)}.`
    : `Paused for Raindrop rate limits — ${hint}`;
}

/**
 * Halt banner text, one precedence for both pages:
 * rate-limit pause > storage write failure > deletions halted > (compact
 * only) self-imposed wake cap. Options shows the wake cap on its own line.
 * @param {{
 *   rateLimitedUntil?: number|null,
 *   lastError?: string|null,
 *   deletionsHalted?: boolean,
 *   lastThrottle?: string|null,
 * }|null|undefined} status
 * @param {{ compact?: boolean, now?: number }} [opts]
 * @returns {string|null}
 */
export function formatHaltBanner(status, { compact = false, now = Date.now() } = {}) {
  const rateUntil = status?.rateLimitedUntil;
  if (rateUntil && rateUntil > now) {
    return compact
      ? `Raindrop rate-limit pause until ${fmtTime(rateUntil)}`
      : `Paused for Raindrop API rate limits until ${fmtTime(rateUntil)}. Sync resumes automatically.`;
  }
  const lastError = status?.lastError;
  if (lastError?.startsWith("Storage write failed")) return lastError;
  if (status?.deletionsHalted && lastError) {
    return compact
      ? lastError
      : `Deletions halted: ${lastError}. Jobs are kept and will retry once resolved.`;
  }
  return compact ? formatLastThrottleNotice(status) : null;
}

/**
 * Match existing dry-run counts.
 * @param {{
 *   matched?: unknown[], alreadyPaired: number, ambiguous: number, conflicts: number,
 *   edgeOnly: number, raindropOnly: number, raindropCount: number, edgeScanned: number,
 * }} plan
 */
export function formatMatchPlanSummary(plan) {
  const would = plan.matched?.length ?? 0;
  return (
    `Would pair ${would}; already paired ${plan.alreadyPaired}; ` +
    `ambiguous ${plan.ambiguous}; conflicts ${plan.conflicts}; ` +
    `Edge-only ${plan.edgeOnly}; Raindrop-only ${plan.raindropOnly} ` +
    `(export ${plan.raindropCount}, Edge ${plan.edgeScanned}).`
  );
}

function repairPruneCount(plan) {
  return plan.pruneBothDead + plan.pruneEdgeDead + plan.pruneRaindropDead;
}

function repairRebindCount(plan) {
  return (plan.edgeRebinds || 0) + (plan.raindropRebinds || 0);
}

/**
 * Repair pairs dry-run counts.
 * @param {Record<string, any>} plan Result of MSG.REPAIR_PAIRS_PLAN
 */
export function formatRepairPlanSummary(plan) {
  const pruned = repairPruneCount(plan);
  return (
    `Pairs now ${plan.pairsBefore}: keep ${plan.keptLive} live, ` +
    `rebind ${plan.edgeRebinds || 0} Edge id(s) and ${plan.raindropRebinds || 0} Raindrop id(s), ` +
    `match ${plan.matched.length} by URL, ` +
    `prune ${pruned} dead (${plan.pruneEdgeDead} Edge id gone, ${plan.pruneRaindropDead} raindrop gone, ` +
    `${plan.pruneBothDead} both). Ambiguous ${plan.ambiguous}, conflicts ${plan.conflicts}, ` +
    `Edge-only ${plan.edgeOnly}, Raindrop-only ${plan.raindropOnly}. ` +
    `Clear ${plan.tombstonesAlive.length} of ${plan.tombstonesTotal} tombstone(s) (raindrop alive), ` +
    `drop ${plan.queuedDeletes} queued delete(s).` +
    (plan.presenceShrink
      ? ` The export has ${plan.presenceShrink.count} raindrop(s), under half of the last ` +
        `${plan.presenceShrink.lastCompleteCount}; applying accepts ${plan.presenceShrink.count} ` +
        "as the new count."
      : "")
  );
}

/**
 * True when applying the repair plan would change nothing in the pair map.
 * Queued deletes alone do not count (matches the Options flow).
 * @param {Record<string, any>} plan
 */
export function repairPlanIsNoop(plan) {
  return (
    plan.matched.length === 0 &&
    repairRebindCount(plan) === 0 &&
    repairPruneCount(plan) === 0 &&
    plan.tombstonesAlive.length === 0 &&
    !plan.presenceShrink
  );
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * True while a Status banner asks the user to act: the halt banner, a tripped
 * delete breaker, or the bulk-queue choice. The summary stands aside then.
 * @param {Record<string, any>|null|undefined} resp GET_STATUS reply
 * @param {number} [now]
 */
export function actingBannerShowing(resp, now = Date.now()) {
  return (
    !!formatHaltBanner(resp?.status, { now }) ||
    !!resp?.deleteBreaker?.tripped ||
    resp?.bulkPrompt?.status === BULK_PROMPT_NEEDS_CHOICE
  );
}

/**
 * Why Repair must wait even though Edge ids are stale, or null when nothing
 * blocks it. Repair prunes every pair whose raindrop is missing from the
 * export and drops every queued delete job, so it waits until no raindrop is
 * missing (a delete awaiting its confirming export or Trash enroll) and the
 * queue is empty. Otherwise the next sync would re-upload a deleted bookmark.
 * @param {Record<string, any>|null|undefined} resp GET_STATUS reply
 * @returns {"no_export"|"raindrop_deletes"|"queue"|null}
 */
export function repairBlocker(resp) {
  const missing = resp?.pairHealth?.staleRaindropId;
  if (missing == null) return "no_export";
  if (missing > 0) return "raindrop_deletes";
  if ((resp.pending ?? 0) > 0) return "queue";
  return null;
}

/**
 * True when Status may offer Repair pairs: bidirectional, Edge ids stale,
 * no raindrop missing from the export, and an empty queue (`repairBlocker`).
 * Conservative on purpose: Manual Sync still offers Repair.
 * @param {Record<string, any>|null|undefined} resp GET_STATUS reply
 */
export function canOfferRepair(resp) {
  return (
    resp?.syncMode === SYNC_MODE.BIDIRECTIONAL &&
    pairHealthNeedsRepair(resp.pairHealth) &&
    repairBlocker(resp) === null
  );
}

const REPAIR_WAIT_TEXT = {
  no_export: "Repair is offered after the next Raindrop check.",
  raindrop_deletes:
    "Repair is offered once no raindrop is missing from the export (usually deletes on " +
    "their way to Edge). If it stays, check Delete settings, or run Repair from Manual Sync " +
    "after reviewing its dry run.",
  queue: "Repair is offered once the queue is empty.",
};

/**
 * One-sentence verdict at the top of Options → Status: does the user need to
 * act? Precedence: failed jobs > changes waiting > Repair held for Raindrop
 * deletes > stale Edge ids > no export yet (bidirectional) > in sync. Waiting
 * states come before Repair because Repair is held until they clear
 * (`repairBlocker`). Returns null
 * while an acting banner is showing (`actingBannerShowing`): the banner is
 * the verdict then and holds the buttons, so the two never disagree.
 * @param {{
 *   pending?: number,
 *   deadLetter?: number,
 *   syncMode?: string,
 *   status?: Record<string, any>,
 *   deleteBreaker?: { tripped?: boolean },
 *   bulkPrompt?: { status?: string },
 *   pairHealth?: import("./pair-health.js").PairHealth|null,
 * }|null|undefined} resp GET_STATUS reply
 * @param {{ now?: number }} [opts]
 * @returns {{
 *   tone: "ok"|"warn"|"neutral",
 *   title: string,
 *   detail: string,
 *   action: "retry"|"repair"|"check"|null,
 * }|null}
 */
export function statusSummary(resp, { now = Date.now() } = {}) {
  if (!resp || actingBannerShowing(resp, now)) return null;
  const failed = resp.deadLetter ?? 0;
  const pending = resp.pending ?? 0;
  const bi = resp.syncMode === SYNC_MODE.BIDIRECTIONAL;
  const h = bi ? resp.pairHealth : null;

  if (failed > 0) {
    return {
      tone: "warn",
      title: `${plural(failed, "change")} failed to sync`,
      detail: "They gave up after repeated errors. Retry puts them back in the queue.",
      action: "retry",
    };
  }
  const repairLater = h && pairHealthNeedsRepair(h) ? repairBlocker(resp) : null;
  const laterText = (n, { also = true } = {}) =>
    `${plural(n, "link")}${also ? " also" : ""} need${n === 1 ? "s" : ""} repair. ` +
    REPAIR_WAIT_TEXT[repairLater];
  if (pending > 0) {
    return {
      tone: "neutral",
      title: `Syncing ${plural(pending, "change")}`,
      detail: repairLater
        ? laterText(h.staleEdgeId)
        : "Nothing for you to do; the queue drains in the background.",
      action: null,
    };
  }
  if (repairLater === "raindrop_deletes") {
    return {
      tone: "neutral",
      title: "Repair is waiting on missing raindrops",
      detail: laterText(h.staleEdgeId, { also: false }),
      action: null,
    };
  }
  if (canOfferRepair(resp)) {
    const n = h.staleEdgeId;
    return {
      tone: "warn",
      title: `${plural(n, "link")} need${n === 1 ? "s" : ""} repair`,
      detail:
        `${n === 1 ? "Its Edge bookmark id is" : "Their Edge bookmark ids are"} gone, usually ` +
        "after Edge renumbered. Repair finds them again by URL; it shows a dry run first.",
      action: "repair",
    };
  }
  if (bi && h?.snapshotAt == null) {
    return {
      tone: "neutral",
      title: "Waiting for the first Raindrop export",
      detail: "Some counts below appear after the next Raindrop check.",
      action: "check",
    };
  }
  return {
    tone: "ok",
    title: "Everything is in sync",
    detail: "Nothing for you to do.",
    action: null,
  };
}
