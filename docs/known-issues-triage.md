# Known-issues triage (2026-12-16)

A ranking of the open items in `known-issues.md`, plus answers to questions
raised during the review. Ranked by the rule in `known-issues.md`: an item moves
up when it can delete or overwrite data, not when it can only cost a duplicate,
a deferred job or performance.

## Done

- **Repair apply could lose a pair recorded between dry-run and apply.**
  `mergeRepairPlan` (`src/lib/repair-pairs.js`) now marks raindrop ids held by
  post-plan pairs as taken before the kept-pairs loop, and skips a stale kept
  pair on one of those ids. Before, it could overwrite the newer pair, because
  `rewritePairs` keeps whichever pair comes last for each raindrop id. Test:
  "mergeRepairPlan does not let a kept pair take a raindrop claimed after the
  plan" in `test/pairs.test.mjs`. Removed from `known-issues.md`.
- Already handled by the staged work: Match and Repair apply now check a planned
  bookmark's url / `dateAdded`, not just its id, and the shrunk-export Repair
  item was reworded as by design.
- **Delete-evidence rule settled (2026-12-20).** AGENTS.md now matches D5 and
  the "Deletes need evidence" table: an id mismatch, a 404, an id-only lookup or
  a single snapshot is never evidence; Trash, or absence from a complete
  snapshot confirmed by a later export, is, and still has to fail the survival
  check. The `sync-engine.md` guardrail that rejected "absence" outright now
  says "absence from a single or incomplete snapshot".
- **Fake Raindrop matches the real API (2026-12-20).** Checked against the test
  account: lists and search are newest-first; `perpage` is clamped to 50 while
  `count` stays the full total; a DELETE on a Trash item removes it for good;
  and a GET on a Trash item returns 200 with `removed: true`, not a 404
  (nothing in `src/` calls `getRaindrop`, so this does not matter today). The
  fake now does all of that, and `_searchMisses` lets a test make search miss.
  `test/fake-raindrop.test.mjs` pins the behavior.
- **Search fallback pages past 50 hits (2026-12-20).** `tryReclaimRaindropByUrl`
  reads up to `SEARCH_FALLBACK_MAX_PAGES` (4) pages. If the cap is reached with
  no URL match, it throws, and the job defers with backoff instead of creating
  a possible duplicate. Tests are in `reclaim.test.mjs`.
- **openspec tasks 9.2–9.4 (2026-12-20).** The build is loaded on the primary
  profile, so the ticks stand. `sync-engine.md`'s rollout section now says done,
  and 9.4 notes that `sync-engine-rewrite.md` was merged into `sync-engine.md`
  and `known-issues.md`.

## Worth doing

Nothing left; see Optional.

## Optional

- **Trash-signal deletes wait for a full export** (`processDeleteEdge`). This
  differs from the spec, but fails safe: the jobs are deferred and show up in
  dead letters. Worth doing only if exports fail often in practice. A Trash
  listing would be a lighter second look than a full export.
- **Small UI items** (pair health showing "0 live↔live" with no snapshot,
  `runTrashHygienePeek` always returning `handled: 0`, the unused
  `trashSafeButtonLabel` argument, Repair progress going to the Manual Sync
  section, migration errors bypassing `handleClientError`). Cheap; do them in
  one sitting.

## Skip or remove from the list

- **The three migration items and `dropLegacyReconcileState`.** One-time
  migration code. If `migrationPartial` is false on every profile, delete the
  migration code instead of fixing it.
- **`job.url` used as evidence after the 7-day ledger prune.** `job.url` only
  exists because `onRemoved` queued the job, so the job itself is evidence of a
  removal, and the removed node's `dateAdded` (checked by `isPairBookmarkLive`)
  guards identity. Suggest dropping the item.
- **Restart URL index, `PAIRS_V1_BACKUP` on an incomplete finish, the 3 MB pairs
  rewrite, id-only Trash records.** These cost an export call or performance,
  or leave a button disabled, but none can lose data.

## Why a fake Raindrop?

There are two test layers, and the test account is already used by one of them:

| | `npm test` (Vitest) | `test:integration`, `test:smoke-bulk` |
|---|---|---|
| Raindrop | In-memory fake | Real API, test account |
| Speed | under 1 second | minutes |
| Covers | Engine logic, edge cases, renumber invariants | Full flows end to end, including the renumber scenario (`scenarioRenumberedIds`) |

The fake stays for the unit tests because:

- **Rate limits.** Raindrop allows about 120 requests a minute. Each unit test
  builds its own state, so the suite would be slow and the tests could make
  each other flaky.
- **Failure cases.** Many tests need exports that fail, shrink or come back
  half-written, or 429 responses at a set moment. A real server cannot produce
  those on demand.
- **Clean state.** Every unit test starts from empty. The real account keeps
  state between runs.

The problem is not having a fake, but that it is easier than the real API. Two
ways to fix that:

1. Make the fake match the real API (preferred). Check the details against the
   test account once.
2. Add integration scenarios for search and paging against the real API. More
   convincing, but slower, and only runs when started by hand.

## What is the search fallback?

Before uploading a bookmark, the engine checks whether Raindrop already has that
URL. If it does, the bookmark is paired with the existing raindrop instead of
creating a duplicate. This is `tryReclaimRaindropByUrl` in
`src/lib/job-processors.js`, and it has two ways to look:

1. **Normal path:** look the URL up in the presence snapshot, the local copy of
   the last full Raindrop CSV export.
2. **Fallback:** if the snapshot is missing, stale or failed to load, call
   Raindrop's search API with the URL and filter the results for an exact match.

Raindrop's search is full-text, not an exact URL lookup, and the code reads only
the first page of 50 results. A common URL (for example, a page on a big site)
can push the exact match off that page. The engine then concludes the URL is not
there and creates a duplicate. This only happens when the snapshot cannot be
used, which tends to be when exports are failing.

## What are 9.2–9.4?

The last tasks in `openspec/changes/sync-engine-rewrite/tasks.md`, under rolling
out the rewrite to the primary Edge profile:

- **9.1** Take a Raindrop export and a copy of the Bookmarks file before loading
  the build on the primary profile.
- **9.2** Load the build. Check that the migration summary appears in the log,
  and that after the first reconcile finish, Status shows zero stale-id pairs
  and an unchanged breaker count.
- **9.3** Check that `PAIRS_V1_BACKUP` is deleted after the next completed
  finish.
- **9.4** Update the rewrite doc's "Known issues" and "Sequencing" to match what
  shipped, and update AGENTS.md if any rule changed.

All four are ticked, but `sync-engine.md` still says the primary-profile rollout
is pending, so either the boxes were ticked early or the doc is out of date.
Also, 9.4 names `docs/sync-engine-rewrite.md`, which has since been merged into
`sync-engine.md` (with known issues moved to `known-issues.md`).

**Answered (2026-12-20):** yes, the build is loaded on the primary profile. The
doc was out of date, not the ticks.
