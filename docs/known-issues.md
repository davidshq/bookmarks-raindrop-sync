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
| Repair apply can lose a pair recorded between dry-run and apply: kept pairs are not checked against raindrop ids already claimed by newer pairs (`rewritePairs` keys by raindrop id, last wins). | `repair-pairs.js` `mergeRepairPlan` | Needs a pair recorded during the dry-run window; costs a lost pair or a duplicate. Repair is manual. | yes |
| Match and Repair apply check a planned bookmark by id only, not that the node still has the planned URL / `dateAdded`. | `match-existing.js` `applyMatchExisting`, `repair-pairs.js` `applyRepairPairs` | The window is a confirm dialog; a renumber needs a browser restart, which closes Options. | yes |
| Migration drops pairs dead on both sides without the `lastSeenRaindropAt > snapshot.at` guard `rebindPass` has. | `pair-migration.js` `resolveMigratedRecords` | One-time v1→v2 migration; dead code once `migrationPartial` is false. Can also run concurrently from startup / drain / reconcile. | yes |
| v1→v2 conversion drops reverse-only and duplicate-raindrop entries without logging; `rewritePairs` drops records with a null bookmark id. | `store.js` | One-time migration / latent. | no |
| `dropLegacyReconcileState` does an unlocked read-modify-write. | `store.js` | Can revert one concurrent `setReconcileState`; next reconcile repairs it. | no |

## Deletes

| Item | Where | Why it can wait | Checked |
|---|---|---|---|
| Trash-signal deletes throw "snapshot unavailable" like absence deletes, count as retries, and can dead-letter. The spec says Trash deletes still run. | `job-processors.js` `processDeleteEdge` | Fails safe (deferred, visible in dead letters); only while exports fail. | yes |
| Edge→Raindrop delete accepts `job.url` alone as evidence after the 7-day `edgeRemoved` ledger entry is pruned. | `job-processors.js` `processDeleteRaindrop` | Only for a job held past 7 days by a tripped breaker the user ignored. Identity is now also checked against the pair (`isPairBookmarkLive`). | yes |
| Repair prunes from an export it knows is incomplete (planner ignores `snapshot.complete`). | `repair-pairs.js` `planRepairFromInputs` | Empty exports are refused; the dry-run shows prune counts and a shrink warning before apply. | partly |
| Absence jobs are removed, not held, while `migrationPartial` is set or absence deletes are off. | `job-processors.js` | Reconcile re-enqueues them later. | no |
| A paired Trash id whose record has no URL is never resolved, so safe-to-empty waits forever. | `reconcile-finish.js` | Only id-only legacy records; the button stays disabled, nothing is deleted. | no |

## Creates, presence and performance

| Item | Where | Why it can wait | Checked |
|---|---|---|---|
| The search fallback reads only the first 50 full-text hits, so an exact URL beyond them counts as "none" and a duplicate is created. | `job-processors.js` `tryReclaimRaindropByUrl` | Runs only without a usable URL snapshot; costs one duplicate. | yes |
| The snapshot restored after a worker restart has no URL index, so the first create after a restart can trigger a full export. | `presence.js` | Costs an export call, not correctness. | no |
| An incomplete but refreshed reconcile finish counts as completed: it arms the cooldown and deletes `PAIRS_V1_BACKUP`. | `reconcile-finish.js` | The backup is never read back anyway. | no |
| Pair mutations rewrite the whole PAIRS item (about 3 MB at 5,800 pairs; no `unlimitedStorage`). | `store.js` `mutatePairs` | Performance only; Match now writes in one batch. | partly |

## Tests and docs

- The fake Raindrop is kinder than the real API: substring URL search that cannot miss, lists oldest-first (real is newest-first), no 50-per-page cap, and deleting a Trash item is a no-op (real deletes it permanently). Tests for the search fallback and list order pass regardless of the code.
- No tests for: a pair recorded during migration, migrating twice, the legacy DEDUP key, `mergeRepairPlan` with rebound kept pairs, Trash deletes with an unusable snapshot, or the 7-day ledger prune.
- `test:live` no longer runs the logic suite.
- AGENTS.md says a missing counterpart is never delete evidence; the rewrite's D5 and the delete-evidence spec treat absence from a complete snapshot (with a second look) as a delete signal. Decide which is the rule and make both say it.
- `openspec/changes/sync-engine-rewrite` tasks 9.2–9.4 are marked done while the primary-profile rollout is still pending (`sync-engine.md`, last section).
- Small items: pair health shows "0 live↔live" with no snapshot; `runTrashHygienePeek` always returns `handled: 0`; `trashSafeButtonLabel` ignores its argument; the Status "Repair pairs" shortcut writes progress to the Manual Sync section; migration errors bypass `handleClientError`.

## Guard against this class of bug

`test/renumber-invariants.test.mjs` fires every event type at a bookmark holding another pair's old id after a renumber and asserts nothing else changes. Add a row there for any new event or job path.
