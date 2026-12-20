# Known issues

Open, deliberately unfixed problems in the sync engine, each with the reason it
is acceptable for now. Fixed items are removed; git history has the original
review (`docs/sync-engine-rewrite-review.md`, deleted 2026-12-16).

**Checked** means confirmed still present in the code on 2026-12-16; the rest
carry over from the 2026-09-28 review and were not re-checked.

Rule of thumb: an item moves up when it can delete or overwrite data, not when
it can only cost a duplicate, a deferred job or performance.

## Pairs and identity

| Item | Where | Why it can wait | Checked |
|---|---|---|---|
| Migration drops pairs dead on both sides without the `lastSeenRaindropAt > snapshot.at` guard `rebindPass` has. | `pair-migration.js` `resolveMigratedRecords` | One-time v1→v2 migration; dead code once `migrationPartial` is false. Can also run concurrently from startup / drain / reconcile. | yes |
| v1→v2 conversion drops reverse-only and duplicate-raindrop entries without logging; `rewritePairs` drops records with a null bookmark id. | `store.js` | One-time migration / latent. | no |
| `dropLegacyReconcileState` does an unlocked read-modify-write. | `store.js` | Can revert one concurrent `setReconcileState`; next reconcile repairs it. | no |

## Deletes

| Item | Where | Why it can wait | Checked |
|---|---|---|---|
| Trash-signal deletes throw "snapshot unavailable" like absence deletes, count as retries, and can dead-letter. The spec says Trash deletes still run. | `job-processors.js` `processDeleteEdge` | Fails safe (deferred, visible in dead letters); only while exports fail. | yes |
| Edge→Raindrop delete accepts `job.url` alone as evidence after the 7-day `edgeRemoved` ledger entry is pruned. | `job-processors.js` `processDeleteRaindrop` | Only for a job held past 7 days by a tripped breaker the user ignored. Identity is now also checked against the pair (`isPairBookmarkLive`). | yes |
| Repair prunes from a suspect (shrunk) export. By design: Repair apply is how the user accepts a real shrink. Pruning only forgets pairs (Repair writes neither side), so the worst case is a duplicate on the next upload. A parse error throws and an empty export is refused. | `repair-pairs.js` `planRepairFromInputs` | Not a delete path; the dry-run shows prune counts and the shrink warning before apply. | yes |
| Absence jobs are removed, not held, while `migrationPartial` is set or absence deletes are off. | `job-processors.js` | Reconcile re-enqueues them later. | no |
| A paired Trash id whose record has no URL is never resolved, so safe-to-empty waits forever. | `reconcile-finish.js` | Only id-only legacy records; the button stays disabled, nothing is deleted. | no |

## Creates, presence and performance

| Item | Where | Why it can wait | Checked |
|---|---|---|---|
| The snapshot restored after a worker restart has no URL index, so the first create after a restart can trigger a full export. | `presence.js` | Costs an export call, not correctness. | no |
| An incomplete but refreshed reconcile finish counts as completed: it arms the cooldown and deletes `PAIRS_V1_BACKUP`. | `reconcile-finish.js` | The backup is never read back anyway. | no |
| Pair mutations rewrite the whole PAIRS item (about 3 MB at 5,800 pairs; no `unlimitedStorage`). | `store.js` `mutatePairs` | Performance only; Match now writes in one batch. | partly |

## Tests and docs

- No tests for: a pair recorded during migration, migrating twice, the legacy DEDUP key, `mergeRepairPlan` with rebound kept pairs, Trash deletes with an unusable snapshot, or the 7-day ledger prune.
- `test:live` no longer runs the logic suite.
- Small items: pair health shows "0 live↔live" with no snapshot; `runTrashHygienePeek` always returns `handled: 0`; `trashSafeButtonLabel` ignores its argument; the Status "Repair pairs" shortcut writes progress to the Manual Sync section; migration errors bypass `handleClientError`.

## Guard against this class of bug

`test/renumber-invariants.test.mjs` fires every event type at a bookmark holding another pair's old id after a renumber and asserts nothing else changes. Add a row there for any new event or job path.
