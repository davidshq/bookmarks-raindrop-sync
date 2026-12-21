# Known issues

Open problems in the sync engine that are understood, bounded, and not yet
worth fixing. How the engine works: [`sync-engine.md`](./sync-engine.md).
Hard rules: [`../AGENTS.md`](../AGENTS.md).

## A job enqueued mid-drain waits for the next wake

`drain()` works from a snapshot of due jobs taken when it starts, and a
reentrant call while one is running returns at once (`drain.js`). A bookmark
event that lands during a heartbeat drain is queued durably but not processed
until the next wake (at most one heartbeat, about a minute). Safe; only
latency.

## A user bookmark with the URL of an in-flight pull-create is treated as the echo

Pull-create arms a one-shot URL match before `chrome.bookmarks.create`
because `onCreated` can fire before the id is known (`claimExtensionCreate`
in `store.js`). If the user creates a bookmark with the same URL in that
window (milliseconds), the user's bookmark is taken for the extension's and
is not uploaded. Reconcile does not fix it: the raindrop already exists, and
the second copy is unpaired. Import or Match pairs it later.

## Folder deletes re-read the pair map once per removed bookmark

`handleBookmarkRemoved` calls `getRaindropId` and `getPairRecord` for every
URL node in the removed subtree, and each one reads and re-indexes the whole
pairs key under the lock. A thousand-bookmark folder delete is a few seconds
of storage reads in the background worker. Load the view once per handler
call if it ever shows up in a log.

## Raindrop collection reparents do not move the Edge folder

Pull applies in-place title renames for mapped folders. Moving a collection to
another parent in Raindrop does not move the mirrored Edge folder; bookmarks
inside it are pulled into the new path one by one, leaving the old folder
behind. (README, "Live capture".)
