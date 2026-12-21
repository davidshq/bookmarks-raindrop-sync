# Proposal

## Why

Options → Status is hard to read. Pair health is one long run-on sentence
in engine jargon ("Pairs 5540: 5526 live↔live, 12 stale Edge id, …"). The
queue line uses terms like "Dead-lettered". Nothing on the page says plainly
whether the user needs to do anything. Since the Sep 2026 desync, people
read this page to decide whether to run Repair, so it has to be clear at a
glance.

## What Changes

- Add a **summary** at the top of Status: one sentence that says whether
  action is needed ("Everything is in sync", "N links need repair",
  "N changes failed", "Waiting for the first Raindrop export"), with the
  matching action button when there is one. Halt banners (rate limit,
  storage failure, deletions halted) keep priority and stay as they are.
- Show the queue as three **tiles**: "Waiting to sync" (with the
  Edge→Raindrop / Raindrop→Edge breakdown when non-zero), "Failed"
  (formerly "Dead-lettered", with Retry/Clear when non-zero), and
  "Last activity".
- Show **pair health as a grouped table** under a "Bookmark links" heading
  instead of one sentence:
  - **Linked:** "Both sides present" (formerly live↔live), "Edge bookmark
    not found" (formerly stale Edge id), "Raindrop not found" (formerly
    stale Raindrop id).
  - **Not linked:** "Only in Edge" and "Only in Raindrop" URLs.
  - **Duplicates:** URLs saved more than once, per side.
  - Each row has a one-line explanation. A headline gives "X of Y links
    are healthy", a bar shows the proportions, and a footer gives the age
    and completeness of the export.
  - A count that is unknown without an export reads "needs export", never
    "?" or 0.
  - The Repair action sits on the stale-id rows it fixes.
- Move the "remove bookmarks whose raindrop is gone from the export"
  checkbox into a collapsed **Delete settings** section under the table.
- Show Raindrop Trash as a **card** with the safe / waiting / partial /
  unknown notice, the time of the last check, and the Check Trash button.
- Repair is offered only for Edge bookmarks not found. A raindrop missing
  from the export is usually a Raindrop delete awaiting confirmation, and
  Repair would drop that delete.
- Delete the unused one-line `formatPairHealth`.

No engine, storage or message changes. GET_STATUS already returns every
field the new layout needs.

## Capabilities

### New Capabilities

_None._

### Modified Capabilities

- `extension-config`: adds a requirement for the Status layout and plain
  wording (summary, queue tiles, grouped pair-health table, "needs export"
  for unknown counts) and limits the Repair prompt to Edge bookmarks not
  found.

## Impact

- `src/options/options.html`, `src/options/options.css`,
  `src/options/options.js`: Status panel markup, styles and rendering.
- `src/lib/pair-health.js`: a pure helper that turns `PairHealth` into
  table rows and a headline, so the wording can be tested.
- `src/lib/status-format.js`: a pure helper for the summary.
- Tests: `test/pair-health.test.mjs` and `test/status-format.test.mjs`.
- `docs/sync-engine.md` ("Pair health and Repair") wording, if it quotes
  the old line.
- The popup is unchanged.
