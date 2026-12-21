# Spec Delta

## ADDED Requirements

### Requirement: Status summary line
The Options Status panel SHALL open with a one-sentence summary that says whether the user needs to act, in this order: failed jobs; changes waiting; Repair waiting on missing raindrops; Edge bookmarks not found; no Raindrop export yet (bidirectional); in sync. While a halt, delete-breaker or bulk-queue banner asks the user to act, the summary SHALL be hidden. When a fix exists on Status, the summary SHALL offer it.

#### Scenario: Healthy install
- **WHEN** Status refreshes with no pending, failed or stale-pair counts and an export exists
- **THEN** the summary says everything is in sync and offers no action

#### Scenario: Stale Edge ids
- **WHEN** the stale Edge id count is greater than zero, the stale Raindrop id count is zero, no jobs have failed and nothing is waiting to sync
- **THEN** the summary states how many links need repair
- **AND** offers the Repair pairs action

#### Scenario: Repair held while a raindrop is missing
- **WHEN** the stale Edge id count is greater than zero and the stale Raindrop id count is greater than zero or unknown
- **THEN** neither the summary nor the pair-health table offers Repair pairs, because Repair prunes every pair whose raindrop is missing and would undo a Raindrop delete awaiting confirmation
- **AND** the summary says Repair is waiting and why

#### Scenario: Repair held while changes are queued
- **WHEN** the stale Edge id count is greater than zero and changes are waiting to sync
- **THEN** the summary reports the changes waiting and says Repair is offered once the queue is empty
- **AND** neither the summary nor the pair-health table offers Repair pairs, because Repair drops queued deletes

#### Scenario: Raindrop missing from the export is not a repair
- **WHEN** only the stale Raindrop id count is greater than zero
- **THEN** the summary does not offer Repair pairs

#### Scenario: Failed jobs take precedence
- **WHEN** dead-lettered jobs exist and pairs are also stale
- **THEN** the summary reports the failed jobs

#### Scenario: Acting banner showing
- **WHEN** a rate-limit, storage-failure or deletions-halted banner, a tripped delete breaker, or a bulk-queue choice is showing
- **THEN** the summary is hidden

### Requirement: Status queue tiles in plain words
The Options Status panel SHALL show the queue as separate labelled values: "Waiting to sync" (total pending, plus the Edge→Raindrop / Raindrop→Edge breakdown when non-zero), "Failed" (dead-lettered count, with Retry and Clear when non-zero), and "Last activity". Status SHALL NOT use "dead-lettered" as the visible label.

#### Scenario: Failed jobs offer controls
- **WHEN** Status refreshes with dead-lettered jobs
- **THEN** the Failed value shows their count
- **AND** Retry and Clear actions are offered

#### Scenario: Empty queue
- **WHEN** pending is zero
- **THEN** Waiting to sync shows 0 without a direction breakdown

### Requirement: Pair health shown as a labelled table
In bidirectional mode, the Options Status panel SHALL show pair health as one labelled row per count, grouped as Linked (both sides present, Edge bookmark not found, Raindrop not found), Not linked (only in Edge, only in Raindrop) and Duplicates (per side). Each Linked and Not linked row SHALL carry a short plain-language explanation. Status SHALL NOT show engine terms such as "live↔live" or "stale id".

#### Scenario: Counts after a complete export
- **WHEN** Status refreshes with pair health computed from a complete snapshot
- **THEN** each count appears on its own labelled row in its group
- **AND** a headline states how many of the linked pairs have both sides present

#### Scenario: Repair next to the rows it fixes
- **WHEN** the Edge bookmark not found count is greater than zero, the Raindrop not found count is zero and nothing is waiting to sync
- **THEN** that row is marked as needing attention
- **AND** one Repair pairs action is shown with the Linked group, reporting its progress next to itself

#### Scenario: Raindrop not found is not an alarm
- **WHEN** only the Raindrop not found count is greater than zero
- **THEN** the row shows its count without an attention mark
- **AND** no Repair pairs action is shown, because a Raindrop delete awaiting confirmation looks the same and Repair would drop that delete

#### Scenario: One-way mode
- **WHEN** sync mode is one-way
- **THEN** the pair-health table is hidden

### Requirement: Unknown pair-health counts are labelled, not zeroed
When a pair-health count cannot be known because there is no export snapshot or the snapshot has no URL index, Status SHALL show that row as needing an export, and SHALL NOT show it as 0 or "?". A footer SHALL state the export's age and SHALL say when the export was incomplete.

#### Scenario: No snapshot yet
- **WHEN** pair health was computed without a presence snapshot
- **THEN** the Both sides present, Raindrop not found, Only in Edge, Only in Raindrop and Raindrop duplicate rows read as needing an export
- **AND** the footer says no export has been taken yet

#### Scenario: Incomplete export
- **WHEN** the snapshot used for pair health is incomplete
- **THEN** the footer states the export age and that it was incomplete

### Requirement: Export-absence delete setting is collapsed
The Status control that turns export-absence deletes on or off SHALL sit inside a collapsed Delete settings section beneath the pair-health table. It SHALL keep its current default and help text.

#### Scenario: Collapsed by default
- **WHEN** the user opens Options Status in bidirectional mode
- **THEN** the Delete settings section is collapsed
- **AND** expanding it shows the export-absence delete checkbox with its current value
