# Tasks

## 1. Pair-health view model (design D1–D3, D7)

- [x] 1.1 Add `describePairHealth(h, now)` to `src/lib/pair-health.js`, returning headline, grouped rows (Linked / Not linked / Duplicates) with plain labels and help text, bar segments that sum to `pairs`, footer (export age, incomplete, or none) and `needsRepair`. Verify with new cases in `test/pair-health.test.mjs`: complete snapshot, no snapshot (unknown rows are `null`), no URL index, and a both-sides-dead pair (segments still sum to `pairs`)
- [x] 1.2 Switch `formatPairHealth()` to the same plain labels (no "live↔live" / "stale id"), update the existing assertions in `test/pair-health.test.mjs`, and verify `npx vitest run test/pair-health.test.mjs` passes
- [x] 1.3 Update "Pair health and Repair" in `docs/sync-engine.md` to the plain names (keeping the engine terms in brackets once, so code readers can map them); verify no "live↔live" remains in `docs/` outside that mapping

## 2. Status summary (design D4)

- [x] 2.1 Add `statusSummary(resp, { haltShowing })` to `src/lib/status-format.js` with precedence failed > repair > no export (bidirectional) > waiting > in sync, returning `null` while a halt banner shows. Verify with `test/status-format.test.mjs` cases for each state, failed-over-repair precedence, one-way mode skipping the export and repair states, and the halt case

## 3. Status panel markup, styles and rendering (design D5, D6)

- [x] 3.1 Restructure `#panel-status` in `src/options/options.html`: summary box, "Sync queue" tiles (keeping ids `pending`, `pendingByDirection`, `deadLetter`, `lastActivity` and the dead-letter row), skip and throttle lines, Trash card, delete breaker, "Bookmark links" section (headline, bar, legend, table, footer, Repair row with `pairHealthRepair` and its status span, collapsed `<details>` Delete settings holding `presenceDeletesEnabled`), then storage, log and archive. Verify the page loads with no console errors
- [x] 3.2 Add the styles to `src/options/options.css` (summary tones, tiles, bar and legend, table, Trash card tones) using the existing tokens plus local ok/amber tokens. Verify `npm run lint` and `npm run format:check` pass
- [x] 3.3 Render in `src/options/options.js`: `renderSummary` (wires its action to Repair / Retry / Pull now with its own status span), `renderPairHealth` from `describePairHealth` via `createElement`/`textContent`, and the Trash card tone plus "Last checked" time. Verify `npm test` passes
- [x] 3.4 Check the extension in Edge (reload the unpacked `src/`) in bidirectional mode: the summary, tiles, table, footer and Trash card render with real data, the Repair shortcut runs its dry-run and reports beside itself, Delete settings starts collapsed, and one-way mode hides the bidirectional-only parts

## 4. Review fixes

- [x] 4.1 Offer Repair only for stale Edge ids (`pairHealthNeedsRepair`, summary count, no attention mark on "Raindrop not found"); verify with new cases in `test/pair-health.test.mjs` and `test/status-format.test.mjs`
- [x] 4.2 Hide the summary while the delete breaker is tripped or the bulk-queue choice is showing, keep a summary Repair result visible after its refresh, drop the brackets from the Waiting to sync breakdown, and delete `formatPairHealth`; verify `npm test`, `npm run lint` and `npm run format:check` pass

- [x] 4.3 Hold Repair (summary and table) while anything is queued, move the acting-banner check into `status-format.js` (`actingBannerShowing`, `canOfferRepair`), and fix the "Raindrop not found" help text; verify the new `test/status-format.test.mjs` cases and `npm test`

- [x] 4.4 Also hold Repair while any raindrop is missing from the export (`repairBlocker`), say why in the summary, and drop the "run Repair" advice from the "Raindrop not found" help text; verify the new `test/status-format.test.mjs` cases and `npm test`

## Workflow follow-up

- Follow-up change, not this one: have the Repair dry-run confirm call out `pruneRaindropDead > 0` (those bookmarks will be re-uploaded)

- Archive with `/opsx:archive` once merged (after `sync-engine-rewrite` is archived, since its ops-hardening delta owns the pair-health computation requirement)
