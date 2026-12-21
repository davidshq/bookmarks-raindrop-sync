# Sync engine: how it works and why

How the engine decides what a pair is, when it may delete, how it knows what
exists in Raindrop, and how it spends the Raindrop request budget. This
describes the code as it is. Hard rules live in [`../AGENTS.md`](../AGENTS.md);
open problems in [`known-issues.md`](./known-issues.md).

Related: [`export-bulk-sync.md`](./export-bulk-sync.md) (bulk lane, Match),
[`raindrop-api-best-practices.md`](./raindrop-api-best-practices.md) (API rules).

Replaces `sync-architecture-right-sizing.md` (2026-09-27, throughput) and
`sync-engine-rewrite.md` (2026-09-28, identity and deletes); both are in git
history, including the panel review of the throughput design.

---

## Why it is built this way

In September 2026 scripts edited Edge's `Bookmarks` file on disk and wrote a
timestamp into its `checksum` field. Chromium reassigns every bookmark id on a
checksum mismatch, so all ~5,800 ids changed and every pair went stale. An
Import then queued 5,285 "unpaired" bookmarks, and the upload path created a
new raindrop for each, forking ~5,500 duplicates. The duplicates were trashed;
reconcile saw the paired raindrop ids gone, concluded "user deleted in
Raindrop", and removed 890 Edge bookmarks, 707 of which still existed in
Raindrop under their original ids.

Three assumptions failed together:

| Assumption | Replaced by |
|---|---|
| An Edge bookmark id is durable identity | Pair records; ids are a cache, `dateAdded` and URL decide ([Identity](#identity)) |
| A plain create never needs to look for an existing raindrop | Every unpaired upload reclaims by URL first ([Creates](#creates-always-reclaim)) |
| A missing counterpart means the user deleted it | Deletes need a positive signal and a failed survival check ([Deletes](#deletes-need-evidence)) |

Separately, the engine used to feel slow because of self-imposed caps (a
15-minute cooldown, fixed 25/55/8 per-tick caps, a "queue busy" mutex), not
Raindrop's limits. [Throughput](#throughput) describes what replaced them.

---

## Identity

A pair is a record keyed by raindrop id (`store.js`, v2 `PAIRS`). The
`byBookmark` / `byRaindrop` / `byUrlKey` maps are derived on every load.

```
{ raindropId, bookmarkId, urlKey, url, collectionId, edgeParentId,
  edgePathAtSync, title, dateAdded, lastSeenEdgeAt, lastSeenRaindropAt }
```

**Is the node at `bookmarkId` still this pair's bookmark?**
(`isPairBookmarkLive` in `pair-rebind.js`)

1. If both the record and the node carry `dateAdded`, it alone decides.
   `dateAdded` survives a renumber and cannot be edited.
2. Otherwise (records from before it was stored): a queued upload for that id
   vouches for it, or the URLs share a match key. A record with no URL at all
   falls back to the id.

Folder→collection map entries and queued upload jobs carry `dateAdded` the
same way (AGENTS.md).

**Stale ids are rebound, never treated as deletes.**

| Where | What happens |
|---|---|
| Reconcile / Repair: `rebindPass` | Stale Edge id: find the bookmark by `dateAdded`, then by URL under `edgePathAtSync`, then by URL anywhere in scope, never a bookmark bound to another live pair. Stale Raindrop id: the oldest snapshot id carrying the URL that is not bound to another live bookmark. Records written after the export began are never judged absent. |
| Upload at an id whose pair belongs to another bookmark | `rehomePair` moves that pair to its own bookmark (handles a two-way swap); the upload never writes onto the other pair's raindrop. |
| Upload of an unpaired bookmark | `reclaimOwnPair` rebinds the one record carrying this node's `dateAdded` to this id. One hop per upload, so renumber chains of any length settle as bookmarks sync. Then reclaim by URL. |
| Queued upload whose id now holds another bookmark | `retargetUpload` moves the job to the id its bookmark (`dateAdded`) holds now. |
| Any delete | Strict: a dated record's bookmark is found by `dateAdded` or not at all, never via a URL copy the user may never have synced. |

Only a record whose URL survives nowhere becomes a delete candidate, and the
rebind pass itself never enqueues a delete.

## Creates always reclaim

Before `createRaindrop`, every unpaired upload looks for an existing raindrop
with its URL (`tryReclaimRaindropByUrl`):

1. The presence snapshot (free when fresh), plus raindrops this engine paired
   after that export began.
2. `searchRaindrops(url)` when the snapshot is stale and cannot be
   refreshed, or predates the job's `createAttemptedAt` (a crashed create).
   Search is full-text and newest-first, so it reads up to
   `SEARCH_FALLBACK_MAX_PAGES` (4) pages of 50. If that cap cuts the results
   off with no URL match, the job defers instead of creating a possible
   duplicate.

A claimable match binds and updates placement. A move whose matches are all
owned by other live bookmarks is dropped; a plain create in that conflict
creates (two bookmarks, two raindrops). Exact URL matches outrank loose ones,
and a loose (tracking-param) match never rewrites `link`.

`createAttemptedAt` is stashed before the POST so a worker death between create
and `recordSynced` reclaims the orphan on retry instead of duplicating.

## Deletes need evidence

A delete runs only with a positive signal **and** a failed survival check.

| Direction | Signal | Identity check | Survival check |
|---|---|---|---|
| Edge → Raindrop | `onRemoved` with a node payload, recorded in the `edgeRemoved` ledger (7-day TTL) | The removed node (`dateAdded`, else URL) must be the pair's bookmark, in the handler and again at drain | Another in-scope copy of the URL, not bound to a different pair, keeps the raindrop and takes the pair |
| Raindrop → Edge | Raindrop id in **Trash**, or absent from a **complete** snapshot (`presenceDeletesEnabled`) | Strict rebind to the pair's own bookmark | Re-run at drain against a *later* export (`signalSeq`): live again, or URL alive under another id, keeps the bookmark (rebind) |

An event with no payload enqueues nothing. A 404 on its own is never evidence.
Excluded folders skip the local remove but still clear the pair.

### Delete circuit breaker

Executed deletes are counted in a rolling 24 h window. At
`max(50, 2% of live pairs)` (`DELETE_BREAKER_*`), deletes stop, Status shows
the halt with the pending count, and the user chooses **Allow these deletes**
or **Discard pending deletes** (jobs dropped, pairs kept). It gates every
`delete-edge` and `delete-raindrop` job.

A halt that waits on the user (breaker, auth failure, storage write failure,
bulk-import pause, missing token) sets a red `!` badge on the toolbar icon.
The breaker, auth and bulk-pause halts also raise one system notification per
new reason, which opens Options (`attention.js`); storage failures and a
missing token are badge-only. Self-resuming pauses (rate limits, wake caps) do neither.

## Presence

One `GET /raindrops/0/export.csv` returns every live id and URL
(`presence.js`). It answers "does this raindrop / URL exist?"; the nested
listing is kept only for **placement**, because the CSV has no collection.

- **Refresh:** heartbeat at most once per quiet interval; on-demand consumers
  (reclaim, delete survival, Repair) when older than
  `PRESENCE_STALE_MS` (10 min). Durable form is ids only, so URL consumers
  re-export after a worker restart.
- **Complete or not:** false on a parse error, a truncated body, zero rows
  while pairs exist, or under half the last complete count once that had
  ≥ 50 rows. A second export at the same count confirms a real cleanup;
  Repair's dry-run lets the user accept a shrink. A snapshot older than 24 h
  never counts as complete for deletes.
- **Stalls:** a due export that did not fit the wake completes on the next
  one (`presencePending`); after `PRESENCE_ONLY_MAX_TRIES` (3) such wakes the
  heartbeat lists again so new, moved and renamed raindrops keep flowing.
- **Trash** (`-99`) stays the fast positive signal for soft deletes.

### Trash hygiene: "Safe to empty Raindrop Trash"

Emptying Trash destroys the soft-delete signal. After that, a delete is found
only by absence from a complete snapshot, and only while absence deletes are
enabled. Options → Status (bidirectional)
shows one line (`trash-hygiene.js`):

| Status | Meaning | What to do |
|--------|---------|------------|
| **Safe to empty Raindrop Trash.** | Full Trash scan done; nothing paired left to enroll | Empty Trash if you want |
| **Don't empty… N still syncing** | Paired deletes still need enrolling | Wait, or click Check Trash |
| **Still checking… click Continue.** | Scan not finished (large Trash or budget) | Click **Continue** (resumes; does not restart) |
| **Click Check Trash before…** | Never checked | Click **Check Trash** |

Heartbeat lists the newest Trash page to enroll deletes but never flips Status
to "still checking" on a truncated pass. **Check Trash / Continue** is the
complete scan (`trashSweep`): each click resumes where the last stopped, items
leaving Trash mid-sweep restart it, and it completes only after a rescan of
the newest page finds nothing new. Ids a partial sweep found stay pending
(`trashPendingIds`) until enrolled.

Safe means soft-deletes were *enrolled* (discovery debt is zero). Queued Edge
deletes may still be finishing (apply debt, shown as Raindrop→Edge pending).

## Pair health and Repair

Status computes, from the snapshot and the tree with no extra requests:
pairs with both sides present (live↔live), Edge bookmark not found (stale
Edge id), Raindrop not found (stale Raindrop id), URLs only in Edge or only
in Raindrop, and URLs saved more than once per side (`pair-health.js`).
Options → Status shows them as a grouped table under "Bookmark links" with
the plain names, a proportion bar and the export age. A count that needs
an export reads "needs export", never 0. The summary line at the top of
Status offers Repair only for Edge bookmarks not found, and only while no
raindrop is missing from the export and the queue is empty: Repair prunes
raindrop-missing pairs and drops queued deletes, so either would undo a
delete in progress. Manual Sync still offers Repair. A raindrop missing
from the export is usually a Raindrop delete awaiting its confirming export,
and Repair would drop that delete, so it is never prompted.

**Repair pairs** runs the same rebind pass as reconcile, re-pairs by URL
against a fresh export, clears tombstones for live raindrops, drops queued
deletes and resets the breaker. Dry-run first, pair map only: no uploads,
pulls, moves or deletes.

---

## Throughput

### Lanes

| Lane | Handles | Mechanism |
|---|---|---|
| **A: live** | Day-to-day creates, edits, moves, deletes | Event enqueue + short drain; heartbeat drain and reconcile |
| **B: bulk** | Thin pairs, HTML import storms | Detect → ask → Match from export → resume A ([`export-bulk-sync.md`](./export-bulk-sync.md)). Drain pauses while the prompt waits |
| **C: presence** | "Is this raindrop gone?" | Trash list + export snapshot ([Presence](#presence)) |

Lane A never silently executes bulk remediation.

### Per-wake budget

MV3 wakes about once a minute and kills an idle worker after ~30 s, so the
budget is per **wake**, not per wall-clock minute (`wake-budget.js`):

- **`X-RateLimit-Remaining` is the throttle.** Spendable = remaining −
  `RATE_LIMIT_RESERVE` (4, sized for the worst-case nested calls in one job),
  re-read after every response. The rate window persists across worker
  restarts; the token bucket is assumed shared with other clients.
- **Cold start is conservative:** unknown remaining allows only
  `BOOTSTRAP_REQS` (6) before following headers.
- **Soft wake caps stay as a backstop:** `SOFT_MAX_REQS_PER_WAKE` (80),
  `SOFT_MAX_MS_PER_WAKE` (20 s), `SOFT_MAX_DRAIN_JOBS_PER_WAKE` (80).
- **Event path is short:** bookmark handlers get a short budget
  (`SHORT_WAKE_REQS`, job caps 25/55) so an event storm cannot burn the
  bucket. Heartbeat, Pull now and Drain now get the full budget.
- **Order within a wake:** drain first, then Trash, then listing with what is
  left. No "queue busy ⇒ skip reconcile" mutex; `busy` means reentrancy only.
- 429 or remaining ≤ reserve sets `rateLimitedUntil`, a hard stop.

### Cadence

`reconcileIntervalMinutes` (default 1, clamped 1–60) is a gap after a
**settled** finish only (`lastSettledAt`). A finish that left work deferred
keeps waking every heartbeat. Pull now forces a cycle and waits out a
rate-limit pause in the same click.

The heartbeat alarm is created only when missing (`heartbeat.js`):
`chrome.alarms.create` on an existing name restarts its period, and the worker
is re-evaluated on every wake, so an unconditional create let a steady trickle
of bookmark events starve reconcile.

Jobs that are **waiting on data** rather than failing (a delete-edge with no
later export yet, an upload whose URL search hit its page cap) throw
`WaitForDataError` and are deferred `DATA_WAIT_DEFER_MS` without counting an
attempt, so an export outage cannot dead-letter a safe delete.

### Storage writers

The Options page is a separate JS context from the service worker, and the
store's mutex is in-process only. Options therefore sends every write
(`setConfig`, `setOverrides`, allowlist) through `MSG.SAVE_SETTINGS`; the
worker is the only writer.

### Status honesty

Status distinguishes a real Raindrop pause (`rateLimitedUntil`) from a
self-imposed stop (`lastThrottle`: `wake_cap` / `bootstrap`), shows pending
jobs by direction, and says why a check was deferred (running, cooldown,
rate limit, bulk pause). Never call an internal cap "rate-limit budget".

---

## Guardrails

Rejected approaches; do not reintroduce:

- Treating an Edge bookmark or folder id as identity without `dateAdded`.
- Treating a 404, an id-only lookup, or absence from a single or incomplete
  snapshot as intent to delete.
- Editing the `Bookmarks` file on disk, running or not (AGENTS.md).
- "Fixing slowness" by raising fixed caps while keeping long cooldowns.
- "Unknown remaining → be bold", or a continuous fill-the-minute loop.
- Heartbeat exporting every wake, or per-id GET rotation as a presence oracle.

## Tests

Vitest (`npm test`). Invariants and where they are tested:

| Invariant | Tests |
|---|---|
| No delete without a positive signal and a failed survival check | `evidence.test.mjs` |
| A create with an existing URL binds instead of forking | `reclaim.test.mjs` |
| Stale Edge / Raindrop ids rebind | `rebind.test.mjs`, `pairs.test.mjs` |
| Identity by `dateAdded` after a renumber (swaps, offloads, folders, deletes) | `identity.test.mjs` |
| After a renumber, any event changes only its own bookmark and raindrop | `renumber-invariants.test.mjs`: add a row for every new event or job path |
| Circuit breaker halts and resumes | `checklist.test.mjs` 7.8 |

Live API scripts (`test:integration`, `test:smoke-bulk`) use the test account
only (AGENTS.md). `test:integration` includes a renumber scenario
(`scenarioRenumberedIds`): delete and URL-edit after a renumber, checked against
real Raindrop.

## Rollout on the primary profile (done)

The rewrite is loaded on the primary Edge profile (openspec
`sync-engine-rewrite` tasks 9.1–9.4), and its v1 → v2 pair migration finished
there. The migration code was then removed (2026-12-20): a fresh install starts
with an empty v2 pair map, and a stored pair map in any other shape is refused
rather than overwritten. A profile still on a v1-era build should be
reinstalled and re-paired with Match existing / Repair pairs instead.
