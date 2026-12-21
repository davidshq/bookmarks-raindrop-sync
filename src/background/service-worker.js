// MV3 service worker — the always-on (but ephemeral) entry point.
//
// It does as little as possible: register listeners, enqueue on bookmark
// events, and run drain/reconcile on events and on a heartbeat alarm. All real
// work and all state live in the lib modules and chrome.storage.
//
// Async handlers await (or chain) their work so Chromium keeps the worker
// alive through fetch/storage. The heartbeat is (re)created on every SW
// evaluation, not only onInstalled/onStartup.

import { ALARM_NAME, HEARTBEAT_MINUTES, KEY, MSG, SYNC_MODE } from "../lib/constants.js";
import { computeAttention, shouldNotify } from "../lib/attention.js";
import { ensureHeartbeat } from "../lib/heartbeat.js";
import {
  tick,
  drain,
  drainNow,
  reconcileNow,
  checkTrashNow,
  refreshReconcileSkipAfterBulkResume,
  handleBookmarkCreated,
  handleBookmarkRemoved,
  handleBookmarkMoved,
  handleBookmarkChanged,
} from "../lib/sync.js";
import { startBackfill } from "../lib/backfill.js";
import {
  runMatchExistingDryRun,
  applyMatchExisting,
  emptyPlan,
  RateLimitError,
} from "../lib/match-existing.js";
import { planRepairPairs, applyRepairPairs, emptyRepairPlan } from "../lib/repair-pairs.js";
import { handleClientError } from "../lib/client-errors.js";
import * as queue from "../lib/queue.js";
import {
  getStatus,
  getLog,
  appendLog,
  getReconcileState,
  getConfig,
  setConfig,
  setOverrides,
  setRaindropFolderAllowlist,
  healStoredConfig,
  getStorageUsage,
  getDeleteBreaker,
  resetDeleteBreaker,
  getPairHealth,
} from "../lib/store.js";
import {
  noteQueueDepthForBulkPrompt,
  snoozeBulkPrompt,
  resolveBulkPromptAfterMatch,
  estimateDrainEtaMinutes,
  formatBulkQueueNotice,
  getBulkPrompt,
} from "../lib/queue-bulk-prompt.js";
import { buildTrashSafePayload } from "../lib/trash-hygiene.js";

/** Create the heartbeat only when missing: create() on an existing alarm resets its period. */
function ensureHeartbeatAlarm() {
  return ensureHeartbeat(chrome.alarms, ALARM_NAME, HEARTBEAT_MINUTES).catch((err) =>
    logSwError("heartbeat alarm", err)
  );
}

/**
 * Run a dry-run planner; a Raindrop rate limit answers with the planner's
 * empty plan instead of failing the message.
 */
async function planOrRateLimited(run, empty) {
  try {
    return await run();
  } catch (err) {
    if ((await handleClientError(err)) && err instanceof RateLimitError) {
      return empty({ reason: "rate_limited" });
    }
    throw err;
  }
}

/** Bulk-queue prompt fields shared by GET_STATUS and GET_BULK_PROMPT. */
async function bulkPromptPayload(bulkPending) {
  return {
    bulkPrompt: await noteQueueDepthForBulkPrompt(bulkPending),
    bulkEtaMinutes: estimateDrainEtaMinutes(bulkPending),
    bulkNotice: formatBulkQueueNotice(bulkPending),
  };
}

function logSwError(context, err) {
  const message = err?.message || String(err);
  console.error(`[ers] ${context}:`, err);
  return appendLog("error", `${context}: ${message}`);
}

/* ---- attention: badge + notification when sync needs the user ---- */

const ATTENTION_NOTIFICATION_ID = "ers-attention";
const ACTION_TITLE = "Bookmarks ↔ Raindrop Sync";
/** Badge state last applied in this worker evaluation ("" = clear). */
let appliedAttention = null;
let attentionRunning = false;
let attentionAgain = false;

/**
 * Mirror computeAttention() onto the toolbar badge and title, and raise one
 * notification per new reason. The last notified key lives in session
 * storage so a worker restart does not re-notify; clearing re-arms it.
 */
async function applyAttention() {
  const [status, config, bulkPrompt] = await Promise.all([
    getStatus(),
    getConfig(),
    getBulkPrompt(),
  ]);
  const attention = computeAttention({ status, bulkPrompt, hasToken: !!config.token });
  const sig = attention ? `${attention.key}|${attention.message}` : "";
  if (sig !== appliedAttention) {
    appliedAttention = sig;
    await chrome.action.setBadgeText({ text: attention ? "!" : "" });
    if (attention) await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
    await chrome.action.setTitle({
      title: attention ? `${ACTION_TITLE}: ${attention.title}\n${attention.message}` : ACTION_TITLE,
    });
  }

  const { attentionNotified = null } = await chrome.storage.session.get("attentionNotified");
  if (shouldNotify(attention, attentionNotified)) {
    await chrome.notifications.create(ATTENTION_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: attention.title,
      message: attention.message,
      priority: 2,
      requireInteraction: true,
    });
    await chrome.storage.session.set({ attentionNotified: attention.key });
  } else if (!attention?.notify && attentionNotified) {
    await chrome.storage.session.set({ attentionNotified: null });
    await chrome.notifications.clear(ATTENTION_NOTIFICATION_ID);
  }
}

/** Coalesce bursts of status writes (every drain step) into serial refreshes. */
async function refreshAttention() {
  if (attentionRunning) {
    attentionAgain = true;
    return;
  }
  attentionRunning = true;
  try {
    do {
      attentionAgain = false;
      await applyAttention();
    } while (attentionAgain);
  } catch (err) {
    console.error("[ers] attention:", err);
  } finally {
    attentionRunning = false;
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (KEY.STATUS in changes || KEY.BULK_PROMPT in changes || KEY.CONFIG in changes) {
    void refreshAttention();
  }
});

chrome.notifications.onClicked.addListener((id) => {
  if (id !== ATTENTION_NOTIFICATION_ID) return;
  void chrome.notifications.clear(id);
  void chrome.runtime.openOptionsPage();
});

// Ensure the alarm whenever this worker starts — not only on install/startup
// (alarms may not survive a browser restart). The guard leaves an existing
// alarm untouched so a wake cannot push the next heartbeat out.
// Heal stale bidirectional config here, not inside getConfig: a read that
// writes can race an Options save and put the old token back.
void ensureHeartbeatAlarm();
void healStoredConfig();
void refreshAttention();

// Heartbeat and config heal already ran above on this evaluation.
chrome.runtime.onInstalled.addListener(() => {
  void appendLog("info", "Extension installed; heartbeat scheduled.");
});

// Registered so Chromium wakes the worker at browser launch: evaluating this
// file ensures the heartbeat (alarms may not survive a restart) and
// restores the attention badge (badge text is not persisted).
chrome.runtime.onStartup.addListener(() => {});

// Live capture: enqueue new bookmarks (URL nodes only) unless pull-suppressed.
chrome.bookmarks.onCreated.addListener((id, node) => {
  void handleBookmarkCreated(id, node).catch((err) => logSwError("onCreated", err));
});

// User deletes: propagate to Raindrop when bidirectional (unless policy-suppressed).
// Folder deletes: Chromium fires once; sync walks removeInfo.node for child URLs.
chrome.bookmarks.onRemoved.addListener((id, removeInfo) => {
  void handleBookmarkRemoved(id, removeInfo).catch((err) => logSwError("onRemoved", err));
});

// Parent-folder moves: enqueue upload so paired raindrops update collection
// placement (same-parent reorder is a no-op). Folder moves fan out to child URLs.
chrome.bookmarks.onMoved.addListener((id, moveInfo) => {
  void handleBookmarkMoved(id, moveInfo).catch((err) => logSwError("onMoved", err));
});

// Title/URL edits and folder renames: paired raindrops get Edge-owned field
// updates; mapped folders rename the Raindrop collection in place.
chrome.bookmarks.onChanged.addListener((id, changeInfo) => {
  void handleBookmarkChanged(id, changeInfo).catch((err) => logSwError("onChanged", err));
});

// Heartbeat: drain + bidirectional reconcile.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  void tick().catch((err) => logSwError("heartbeat", err));
});

// Message API for the options page and popup.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case MSG.RUN_BACKFILL: {
          const result = await startBackfill();
          await drainNow();
          sendResponse({ ok: true, ...result });
          break;
        }
        case MSG.DRAIN_NOW: {
          await drainNow();
          sendResponse({ ok: true });
          break;
        }
        case MSG.RECONCILE_NOW: {
          // Goes through sync.reconcileNow so RateLimitError sets the global gate
          // (same path as heartbeat), not only a UI error string.
          const result = await reconcileNow();
          sendResponse({ ok: true, ...result });
          break;
        }
        case MSG.GET_STATUS: {
          const config = await getConfig();
          const pendingByDirection = await queue.sizeByDirection();
          const pending = pendingByDirection.total;
          const bulk = await bulkPromptPayload(await queue.bulkImportSize());
          const reconcile = await getReconcileState();
          const trashSafe =
            config.syncMode === SYNC_MODE.BIDIRECTIONAL ? buildTrashSafePayload(reconcile) : null;
          sendResponse({
            ok: true,
            status: await getStatus(),
            pending,
            pendingByDirection,
            deadLetter: await queue.deadLetterSize(),
            storage: await getStorageUsage(),
            log: await getLog(),
            reconcile,
            syncMode: config.syncMode,
            ...bulk,
            trashSafe,
            pairHealth: await getPairHealth(),
            deleteBreaker: {
              ...(await getDeleteBreaker()),
              queuedDeletes: (await queue.list()).filter(queue.isDeleteJob).length,
            },
          });
          break;
        }
        case MSG.ALLOW_DELETES: {
          const held = (await queue.list()).filter(queue.isDeleteJob).map((j) => String(j.id));
          await resetDeleteBreaker({ allowJobIds: held });
          await appendLog(
            "info",
            `Delete circuit breaker: user allowed ${held.length} held delete(s); they run without counting toward the next window.`
          );
          await drain();
          sendResponse({ ok: true });
          break;
        }
        case MSG.DISCARD_DELETES: {
          const dropped = await queue.removeWhere(queue.isDeleteJob);
          await resetDeleteBreaker();
          await appendLog("info", `Discarded ${dropped} queued delete job(s); pairs kept.`);
          sendResponse({ ok: true, dropped });
          break;
        }
        case MSG.SAVE_SETTINGS: {
          // Options sends its writes here so one JS context holds the storage
          // lock; a direct write from the page could race a worker write.
          if (msg.config && typeof msg.config === "object") await setConfig(msg.config);
          if (msg.overrides && typeof msg.overrides === "object") {
            await setOverrides(msg.overrides);
          }
          if (msg.allowlist && typeof msg.allowlist === "object") {
            await setRaindropFolderAllowlist(msg.allowlist);
          }
          sendResponse({ ok: true, config: await getConfig() });
          break;
        }
        case MSG.REPAIR_PAIRS_PLAN: {
          sendResponse(await planOrRateLimited(planRepairPairs, emptyRepairPlan));
          break;
        }
        case MSG.REPAIR_PAIRS_APPLY: {
          const result = await applyRepairPairs(msg?.plan);
          sendResponse(result);
          break;
        }
        case MSG.GET_BULK_PROMPT: {
          const pending = await queue.size();
          const bulkPending = await queue.bulkImportSize();
          sendResponse({ ok: true, pending, ...(await bulkPromptPayload(bulkPending)) });
          break;
        }
        case MSG.CONTINUE_BULK_DRIP: {
          const bulkPrompt = await snoozeBulkPrompt();
          await refreshReconcileSkipAfterBulkResume();
          await drain();
          sendResponse({ ok: true, bulkPrompt });
          break;
        }
        case MSG.CHECK_TRASH: {
          const result = await checkTrashNow();
          sendResponse({ ok: !!result.ok, ...result });
          break;
        }
        case MSG.RETRY_DEAD_LETTER: {
          const retried = await queue.retryDeadLetter();
          if (retried > 0) await drain();
          sendResponse({ ok: true, retried });
          break;
        }
        case MSG.CLEAR_DEAD_LETTER: {
          await queue.clearDeadLetter();
          sendResponse({ ok: true });
          break;
        }
        case MSG.MATCH_EXISTING_PLAN: {
          // Options keeps the full matched list for Apply.
          sendResponse(await planOrRateLimited(runMatchExistingDryRun, emptyPlan));
          break;
        }
        case MSG.MATCH_EXISTING_APPLY: {
          const matched = msg?.matched;
          if (!Array.isArray(matched)) {
            sendResponse({ ok: false, paired: 0, error: "Missing matched list from dry-run" });
            break;
          }
          const result = await applyMatchExisting(matched, {
            liveRaindropIds: Array.isArray(msg?.raindropIds) ? msg.raindropIds : undefined,
          });
          if (result?.ok) {
            // Resume drip after pairing; snooze so a still-large queue does not re-arm immediately.
            await resolveBulkPromptAfterMatch();
            await refreshReconcileSkipAfterBulkResume();
            await drain();
          }
          sendResponse(result);
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message: ${msg?.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true; // keep the channel open for the async sendResponse
});
