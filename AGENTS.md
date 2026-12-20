# Agent rules for this repository

## Never edit the browser's Bookmarks file on disk

Do not read-modify-write `~/.config/microsoft-edge/*/Bookmarks` (or any Chromium
profile's `Bookmarks` file) from a script, and do not restore a `Bookmarks.bak`
over it while the browser is closed. Use the `chrome.bookmarks` API from the
extension instead.

Why: Chromium stores an MD5 `checksum` in that file. When the stored checksum
does not match the content on load, Chromium **reassigns every bookmark id**.
On 2026-09-27 a script rewrote the file (and put a timestamp in `checksum`);
Edge renumbered ~5,800 bookmarks, every entry in the extension's pair map
became stale, a subsequent Import created ~5,500 duplicate raindrops, and the
delete-propagation path then removed hundreds of Edge bookmarks.

## Never treat an Edge bookmark id as durable identity

Bookmark ids are a cache, not a key. Any pairing between Edge and Raindrop must
be recoverable from the URL (plus path) and must rebind by URL when an id is
gone, instead of concluding that the user deleted the bookmark.

An id mismatch, a 404, an id-only lookup, or a single snapshot is never
evidence of intent to delete. The only delete signals are the ones in
`docs/sync-engine.md` ("Deletes need evidence"): on Edge, an `onRemoved` event
carrying the node payload; on Raindrop, the id in Trash, or its absence from a
complete export snapshot (absence deletes enabled, migration complete) that a
later, independent export confirms. Even then, nothing is deleted while
another live copy of the URL survives (the survival check).

The same applies to folder ids. Any stored map keyed by a Chromium id
(bookmark or folder: pairs, `folderCollections`, upload jobs) must also carry
that node's `dateAdded` and compare it against the live node before acting on
the id. `dateAdded` survives a renumber and cannot be edited; an id alone
never proves the node is the one the entry was recorded from.

## Live Raindrop tests use the test account only

Every live API run (integration, smoke, spike, ad-hoc scripts) uses the test
account token in `.tmp/raindrop_token`; its Raindrop user id is in
`.tmp/raindrop_test_account_id` (never commit either). Never write to the main
account; its token in `.tmp/raindrop_main_token` is only a read source for
`scripts/seed-test-account.mjs` and for the pre-change backup exports below
(`GET …/export.csv`). New live scripts must call
`assertTestAccount(token)` before their first write.

## Before any destructive sync change

Take a Raindrop export and a copy of the Bookmarks file first. Incident backups
and analysis for the Sep 2026 desync live outside the repo in
`~/backups/edge-raindrop-sync/`.
