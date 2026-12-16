# Export bulk sync lane

See also: [`raindrop-api-best-practices.md`](./raindrop-api-best-practices.md) (export vs live listing, rate budget) and [`sync-engine.md`](./sync-engine.md#lanes) (live vs bulk lanes).

The bulk lane handles large or thinly paired libraries: detect → ask → optional dry-run → Match from `export.csv` → continue the live operation. Heartbeat never enters it. Bulk is **guided** when you start Import/Pull, when the **durable queue** crosses a depth threshold (external imports), and via a Manual Sync power-user Match control as fallback.

## Guided flow (Import / Pull)

1. **Detect** (local only — bookmarks + pair map + folder policy; no export yet):
   - Shared walk: `scanImportScope()` in `backfill.js` (same exclude / already-paired rules as Import enqueue).
   - Import: unpaired would-queue ≥ 200, **or** `edgeScanned` ≥ 100 with in-scope pair coverage (`paired / (unpaired + paired)`) &lt; 30%.
   - Pull (bidirectional): **only** `edgeScanned` ≥ 100 with that coverage &lt; 30% (not the unpaired Import threshold).
   - Size gate uses all scanned URL nodes (including excluded); coverage ignores excluded.
2. **Ask**: Match from export first / continue without matching / cancel.
3. **Optional dry-run**: review would-pair / ambiguous / conflict counts.
4. **Apply**: record unambiguous pairs only (no upload, pull, move, or delete).
5. **Continue** the original Import or Pull.

Options Manual Sync shares one helper (`withBulkMatchGate` in `options.js`) for Import and Pull so the ask/Match/abort path cannot drift; the Status queue-depth banner keeps its own Match entry point. The compact **popup** Import/Pull controls do **not** run this gate (queue-depth pause still applies if pending crosses 150).

## Queue-depth prompt (external import / already-swollen queue)

Large dumps often arrive **outside** Manual Sync: Edge HTML import (or a Raindrop pull storm) fires hundreds of `onCreated` / pull-create jobs. Status can show pending 1k+ with no Import click.

1. **Detect**: queued import/create jobs (`upload` + `pull-create`, via `queue.bulkImportSize()`) ≥ 150 (`QUEUE_BULK_PENDING_THRESHOLD`) and no active snooze. Delete and update backlogs do not arm the prompt because Match existing cannot reduce them.
2. **Pause**: drain (and heartbeat reconcile) stop while `bulkPrompt.status === needs_choice`. Live bookmark events may still enqueue — pending can keep rising until you open Options.
3. **Status notice**: Options → Status shows pending import count, a short drip ETA, and **Match from export** / **Continue drip**.
4. **Match** reuses the same export Match flow as Import gates (pairs only, written in one locked batch).
5. **Continue drip** clears the pause and snoozes until queued import jobs drop below half the threshold (75), so the banner does not reappear every minute on the same backlog.

Activity log records a coalesced line while drain is paused.

## Match existing

Uses `GET /raindrops/0/export.csv` (all except Trash). Match records pairs only for unambiguous URL matches; it never uploads, pulls, moves or deletes. A raindrop already paired to a bookmark that is still that pair's bookmark (by `dateAdded`, or URL for older records; see `isPairBookmarkLive` in `pair-rebind.js`) is a conflict, not a match. Stale ids after a renumber are resolved by the rebind pass ([`sync-engine.md`](./sync-engine.md#identity)), not by Match.

Dry-run plan and Apply share `classifyPairClaim()` so conflict / already-paired / match verdicts cannot drift. Apply re-validates every row under the pair lock and persists `pairs` in a single `chrome.storage.local` write.

## Export limits

- CSV has `id` + `url` but **not** collection path — placement still needs live Pull.
- Export is a snapshot; live sync continues afterward.

Raindrop has no multi-create REST endpoint, so Match plus the adaptive drip is the whole remediation.

## Never edit the Bookmarks file

Never edit Chromium's on-disk `Bookmarks` file, whether the browser is running or closed, and never restore a `Bookmarks.bak` over it. A checksum mismatch makes Chromium reassign every bookmark id. Use `chrome.bookmarks`. See `AGENTS.md` for the Sep 2026 incident.

## Testing

Automated (no real Edge tree):

| Layer | Script | What it covers |
|-------|--------|----------------|
| Pure logic | `test/logic.test.mjs` | Heuristics, CSV/`planMatchFromExport`, queue-prompt state machine, Options HTML control ids |
| Engine (mocked chrome + Raindrop) | `test/checklist.test.mjs` **7.5–7.7** | Enqueue arms `needs_choice`; drain/tick pause (zero Raindrop writes / no export.csv); Continue drip resume; `applyMatchExisting` → pairs + Import skip; `scanImportScope` exclude/pair rules; Pull bulk gate off in one-way |

```bash
npm test
```

Options UI smoke (Playwright's bundled Chromium, fresh profile + unpacked extension; does **not** touch your normal Edge/Chrome Favorites):

```bash
npx playwright install chromium   # once
# token via scripts/lib/test-harness loadToken (.tmp/raindrop_token or RAINDROP_TOKEN)
npm run test:smoke-bulk            # headless
SMOKE_HEADED=1 npm run test:smoke-bulk   # visible window (still a throwaway profile)
```

Branded Chrome and Edge removed the flags that side-load an unpacked
extension, so the smoke runs Playwright's Chromium (`channel: "chromium"`).

Covers: Status bulk banner show/hide, Continue drip snooze, Match from banner + Manual Sync Match (live `export.csv`, Apply cancelled), Import bulk-gate cancel (no queue growth). Apply of pairs is intentionally not confirmed so your live Raindrop library is not paired into an empty smoke profile.

## Related

- Presence snapshot from the same export: [`sync-engine.md`](./sync-engine.md#presence)
- OpenSpec: `export-bulk-sync-lane`, `queue-depth-bulk-prompt`
