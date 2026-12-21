# Design

## Context

Status is rendered by `refreshStatus()` in `src/options/options.js` from one
GET_STATUS reply. Pair health arrives as a stored `PairHealth` object
(`src/lib/pair-health.js`). Its nullable fields already separate "unknown"
from zero. Today the page passes that object through `formatPairHealth()`
into a single `<p>`. The visual reference is the mockup from the request
(sample states: needs repair, all healthy, no export).

## Goals / Non-Goals

**Goals:**
- Keep wording and precedence in pure, testable functions. The DOM code
  only places their output.
- Keep every element id that other code or tests depend on (`pending`,
  `pendingByDirection`, `deadLetter`, `lastActivity`, `checkTrash`,
  `pairHealthRepair`, `presenceDeletesEnabled`, …).

**Non-Goals:**
- No change to GET_STATUS, the engine, storage, or the popup.
- No dark mode. The palette stays light-only, as `base.css` says.

## Decisions

### D1. `describePairHealth(h, now)` returns a view model, not HTML
It returns `{ headline, groups: [{ title, rows: [{ key, label, help, value,
attention }] }], segments: [{ key, label, count }], footer, needsRepair }`.
`value` is a number, or `null` for "needs export". `options.js` builds the
DOM with `createElement`/`textContent`, as the activity log already does,
so no stored string reaches `innerHTML`. *Alternative:* return an HTML
string. That is simpler to render but harder to test and an XSS risk if a
field ever holds text.

### D2. The proportion bar partitions the pairs exactly
The stale-Edge and stale-Raindrop counts can overlap: a pair with both ends
gone counts in both. So the bar does not use the row counts directly. Its
segments are `liveLive` (healthy), `staleEdgeId` (Edge bookmark not found),
and `pairs − liveLive − staleEdgeId` (Edge present, raindrop not found).
These three sum to `pairs`. Without a snapshot there is a single grey
"unknown" segment plus `staleEdgeId`. The table rows keep the real
per-side counts.

### D3. Repair is offered only for Edge bookmarks not found
`pairHealthNeedsRepair()` is now `staleEdgeId > 0`, and the summary count is
`staleEdgeId`. `canOfferRepair(resp)` also requires `staleRaindropId === 0` and an
empty queue, for both the summary and the table button
(`repairBlocker(resp)` names which one blocks). Repair's plan prunes every
pair whose raindrop is missing from the export, which includes deletes
still waiting for a confirming export or a Trash enroll (not in the queue
yet), and it drops every queued delete job. Either would let the next sync
re-upload a deleted bookmark. While Repair waits, the summary says so and
why. The rule is deliberately conservative: at worst Status does not offer
Repair when it could have, and Manual Sync still offers it. A raindrop missing from the export is what a Raindrop delete
looks like until a second export confirms it. Repair would prune that pair
and drop the queued delete, and the next sync would re-upload the bookmark.
So "Raindrop not found" is shown as a plain count with help text, never as
an alarm or a Repair prompt. Repair stays available on Manual Sync. This
narrows `sync-engine-rewrite`'s "Pair health in Status" scenario, whose
delta is updated to match.

### D4. `statusSummary(resp, { haltShowing })` lives in `status-format.js`
It returns `{ tone: "ok"|"warn"|"neutral", title, detail, action:
"repair"|"retry"|"check"|null }`, or `null` while any banner that asks the
user to act is showing (`actingBannerShowing(resp)`, which is pure and
tested): the halt banner, a tripped delete breaker, or a bulk-queue choice. Those banners already are the verdict and hold the
buttons, and hiding ours guarantees the two never disagree. A failed
Raindrop check gets no state of its own: auth failures already set
deletions-halted, and what's left retries on the next heartbeat. The order follows the spec: failed > waiting to sync > Repair waiting on missing
raindrops > repair > no export (bidirectional) > in sync. *Alternative:* fold halt
states into the summary. That would duplicate `formatHaltBanner`
precedence in a second place.

### D5. Summary actions reuse the existing flows and report next to
themselves
- "repair" calls `runRepairPairsUi(summaryStatusEl)`. The status line is
  cleared when a summary action is clicked, not when the summary changes,
  so a Repair result stays visible after the refresh it triggers.
- "retry" clicks the existing Retry failed button, which reports under the
  queue tiles.
- "check" opens the Manual Sync tab instead of starting a pull from Status.
  A first pull goes through the bulk-Match gate, and that flow and its
  progress live on Manual Sync.

The Linked-group Repair button keeps id `pairHealthRepair` and its own
status span. There is one Repair per place, not one per row, because a
single Repair pass fixes both kinds of stale pair (spec scenario "Repair
next to the rows it fixes").

### D6. The Trash card shows the time of the last check
GET_STATUS already sends `trashSafe.trashHygieneAt`. The card shows the
notice plus "Last checked <time>", which closes the existing requirement
that the copy include the last peek time. Tone: green for `safe`, amber
for `waiting`/`partial`, neutral for `unknown`.

### D7. Wording lives in one place
Row labels and help text are constants in `pair-health.js`, next to the
counts they describe. The one-line `formatPairHealth()` is deleted: nothing
else used it, and an unused copy of the wording would drift.

## Risks / Trade-offs

- [Tests or docs that match the old "live↔live" wording break] → Update
  `test/pair-health.test.mjs` and `docs/sync-engine.md` in the same task
  group as the wording change.
- [The summary can sound reassuring while a background check is deferred]
  → The reconcile-skip and wake-throttle lines stay directly under the
  tiles, unchanged.
- [More vertical space than one line] → The Delete settings section is
  collapsed, and Not linked / Duplicates are small rows. The table is
  about the height of the old wrapped paragraph plus the checkbox.
