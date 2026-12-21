// "Needs you" state: sync has stopped something until the user acts.
// Pure (no chrome.*), so the precedence and wording are unit-tested. The
// service worker turns the result into a toolbar badge and, once per new
// reason, a system notification; the popup shows the same message.
//
// Self-healing pauses (rate limits, wake caps) are not attention: they resume
// on their own and would only teach the user to ignore the badge.

import { isBulkDrainPaused } from "./queue-bulk-prompt.js";

/**
 * @typedef {{
 *   key: "no-token"|"storage"|"delete-breaker"|"auth"|"bulk-pause",
 *   title: string,
 *   message: string,
 *   notify: boolean,
 * }} Attention
 */

/**
 * The one condition to surface, by precedence: missing token > delete circuit
 * breaker > storage write failure > auth halt > bulk-import pause.
 * @param {{
 *   status?: Record<string, any>|null,
 *   bulkPrompt?: { status?: string }|null,
 *   hasToken?: boolean,
 * }} input
 * @returns {Attention|null}
 */
export function computeAttention({ status, bulkPrompt, hasToken = true } = {}) {
  if (!hasToken) {
    // Fresh installs land here before the user has opened Options: badge only.
    return {
      key: "no-token",
      title: "Raindrop token needed",
      message: "Sync is off until a Raindrop token is saved in Options → Settings.",
      notify: false,
    };
  }
  const lastError = status?.lastError || "";
  // The breaker outranks storage: it is sticky and needs Allow or Discard,
  // while a storage failure's lastError flaps and is badge-only.
  if (status?.deleteBreakerTripped) {
    const held = Number(status.heldDeletes) || 0;
    const limit = status.deleteBreakerLimit;
    return {
      key: "delete-breaker",
      title: "Deletes held: review needed",
      message:
        (held > 0 ? `${held} delete(s) are held` : "Deletes are held") +
        (limit != null ? ` after ${limit} ran in 24h` : "") +
        ". Open Options → Status to Allow or Discard them.",
      notify: true,
    };
  }
  if (lastError.startsWith("Storage write failed")) {
    return {
      key: "storage",
      title: "Storage write failed",
      message: `${lastError}. Open Options → Status.`,
      // Badge only: drain clears lastError each pass, so a lasting failure
      // (quota) flaps and would re-raise a sticky notification every drain.
      notify: false,
    };
  }
  if (status?.deletionsHalted) {
    return {
      key: "auth",
      title: "Sync stopped: Raindrop rejected the token",
      message: `${lastError || "Authentication failed"}. Check the token in Options → Settings.`,
      notify: true,
    };
  }
  if (bulkPrompt && isBulkDrainPaused(bulkPrompt)) {
    return {
      key: "bulk-pause",
      title: "Sync paused: large import queue",
      message: "Open Options → Status to Match from export or continue dripping.",
      notify: true,
    };
  }
  return null;
}

/**
 * Whether to raise a notification for `next`, given the key last notified.
 * Notifies once per reason; a cleared state re-arms it so the next trip
 * notifies again.
 * @param {Attention|null} next
 * @param {string|null} lastNotifiedKey
 */
export function shouldNotify(next, lastNotifiedKey) {
  return !!next?.notify && next.key !== lastNotifiedKey;
}
