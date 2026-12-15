# Party Loot — Pathfinder 1e · v0.7.0

**Target:** Foundry Virtual Tabletop 13, Pathfinder 1e system 11.x.  
**Install:** in Foundry, **Add-on Modules → Install Module**, paste `https://github.com/gpessoag-wq/party-loot/releases/latest/download/module.json`.  
**Module ID:** `party-loot` (unchanged since v0.1).  
**UI:** English. Original source: *THE TRUE TABLES OF RANDOM LOOT.xlsx* (14 sheets; original subtables, results and hyperlinks retained).

> **Experimental module:** Its game logic has automated and simulated Foundry API tests, and the interface has browser-based visual checks. The v13 update has **not** been tested inside a running Foundry v13/PF1e 11.x world yet. Always back up the world and test with a duplicate before using live.


## Stability update — v0.6.0

This release focuses on preventing corrupt item data from reaching PF1e character sheets. For exact changes, test scenarios and safe upgrade instructions, read [CHANGELOG_0.6.md](CHANGELOG_0.6.md).

GM maintenance buttons in **Party Stash**: **Check Stash**, **Check Party** (read-only diagnostics) and **Repair Legacy** (stash-only, confirmation required). Always back up the world before running repairs.

**New item and transfer safety:** all physical items are normalized and checked before destination Actor creation; complex and unsupported records are blocked instead of inserted. `system.weight` always uses `{value: number}`. Quick Item Editor preserves `weight.value`. Transfer and backup recovery now explicitly report partial failure and prevent silent duplication.

## Upgrade

1. **Back up your world**, including the Actors and world settings. Do not install while anyone is actively rolling or transferring items.
2. Shut down Foundry. Unzip into `FoundryVTT/Data/modules/party-loot/`, replacing the previous module files, keeping the original folder ID `party-loot`.
3. Restart Foundry and activate **Party Loot — Pathfinder 1e**. Open it from the **Token Controls** gem or from the Actors sidebar.
4. Existing stash, active sessions, party members, themes, spreadsheet contents and operation history are kept. Newly introduced settings use safe defaults.

The module relies on a **connected active GM client** to validate rolls and item movements. The GM need not manually select the roller. Players can start independent sessions and voluntarily use **Take the Dice**.

## Current features and updates

### Shared Stash

- Search by name; filter by category (*Weapon, Equipment, Consumable, Magic, Other*) and review status (*Ready, Partial, Needs Review*). Sort by name, amount, value and review.
- **Claim Item:** select the recipient character and click the hand icon beside an item. The GM can choose *Approval required* (default) or *Instant transfer* under **Party Members → GM Controls**. Player ownership and allowed actions are checked.
- **Pending Claims:** requests appear above the Stash inventory; GM can approve or reject them.
- **Undo last transfer:** GM-only. The module verifies the destination item has not been edited/moved and, for partial stacks, checks the original stack is unchanged. If either item has changed, undo fails safely instead of duplicating or deleting an item. Full-stack undo recreates an item in the source Actor; the embedded Item ID may change.
- **Quick send:** select an item with the target icon in its row, then select a pinned party character. The target Actor must be owned by the requesting player, or the action must be performed by the GM.
- **Item Review Status:** labels reflect whether item data comes from a native PF1e source and whether important modifications were automatically handled. Manually mark a status in **Quick Edit**; this is a review flag, not a guarantee of full Pathfinder rules automation.
- **Quick Edit:** GM can edit item name, quantity, price, weight, identified state, numerical enhancement (weapons/equipment) and notes. Use the normal native PF1e Item sheet for advanced rules changes. Changes are made to the actual Actor-embedded item.
- **Compendium Mapping:** GM can associate a loot name with a specific Item UUID (world Item or compendium Item). Future results with that exact normalized name use the saved mapping. The *Map* button **does not replace existing stash items**. Use the *Replace with matched item* button separately, where applicable.

### Guided rolls

- **Live Session Dashboard:** glance at parallel sessions, current roller, progress and next step. Click to watch one.
- **Roll Summary Card:** on completion, shows the resulting item, tier/category and step count. Detailed roll trace remains in the session log and Foundry chat.
- **Roll animations:** subtle client-only die animation on clicking the roll button; optional checkbox under Guided Rolls. Respects reduced-motion CSS preferences.
- **Shared Roll Presets:** GM can save and remove up to 15 presets; anyone can apply one to a new session.
- **Configurable supplemental probabilities:** under **Party Members → GM Controls**. Tier weights (Minor/Medium/Major) are whole-number weights, default **1/1/1**. The remaining distributions are percentages: Lesser **50%**, Ranged **50%**, Shield **50%**, Special material **5%**. Changes affect **only new sessions**. Spreadsheet probabilities remain untouched.
- **Magic-item spells:** as in the previous version, scrolls, potions and wands roll spell level and CL from the original sheet and select a spell from available PF1e compendiums. Metadata is kept for GM review; when the compatible native PF1e converter is available, the module attempts to produce a functioning consumable. If conversion fails or no spell source is present, it uses a **reference-only entry** with a price estimate rather than inventing spell actions.

### Party and history

- Linked party Actors remain pinned at the top; the large Actor editor is collapsed by default.
- **Party Inventory Overview:** expandable, limited previews of inventory for Actors the user has permission to see. Players never gain ownership permissions through the module; the GM can enable expanded overview visibility for readable Actors.
- **Player Permissions:** toggle deposit, withdraw, claims and party inventory overview visibility. Legacy Foundry settings for player roll and withdrawal are still respected.
- **History:** filter by text/action, see operation metadata, paginate 30 rows, and export the filtered records as CSV (GM). The **Clear Party History** action remains GM-only and requires confirmation.
- **Backup & Restore:** export a JSON snapshot containing the stash items, operation history, roll sessions, party references, claims, mappings, presets and settings. Restoring creates a **new Party Stash Actor** and keeps the old Actor in the world for recovery. As a precaution, historical undo transactions are marked archived and pending claims are marked expired after restore. They cannot act on the previous stash by mistake.

## Known limitations

1. The module has not been validated in the **actual** Foundry v11.315/PF1e 10.8 application. Test group permissions, drag/drop, partial stacks, consumables and player claims in a copy of your world.
2. Foundry compendium Items can differ by system revision. Generated +X equipment and consumables must be inspected before use. Special abilities/materials without verified rules automation are recorded for review rather than given fabricated effects.
3. Original spreadsheet percentile overlaps/missing ranges remain unchanged; the affected step must be visibly rerolled. Supplemental tier/equipment probabilities are not original XLSX rules.
4. **Undo** intentionally refuses to proceed if the original/destination item was modified or moved after the transfer. A GM can always fix a disputed item using the native Actor inventory and the History audit trail.
5. Restoring creates a **new stash Actor** and switches the module setting. It does not delete or replace your previous stash. Roll sessions and old History entries may refer to prior Item IDs; pending claims and undo records are therefore not reactivated.
6. Backups up to 750 Item records and 4 MB of JSON can be restored via the UI. The source XLSX catalog is packaged with the module and not included in the JSON backup.
7. This is a community module using Foundry's client-side module socket. Use it only with trusted players; it is not a hardened server-side authorization service.

## Validation performed outside Foundry (v0.6)

- 3,000 complete *Fully Guided* and 1,000 *Custom* state-machine sequences (no blocked flows), including mixed source-table results.
- Mocked API integration: partial transfer, exact undo, undo refusal after edits, pending claim and approval, custom probabilities, presets, persistent mapping and non-destructive restore.
- Browser previews at 970 px and 560 px without horizontal document overflow on Roll, Stash, Party and History views.

Foundry VTT developer documentation: https://foundryvtt.com/api/v11/

See `CHANGELOG_0.6.md` for the 24-group/20,304-assertion regression suite and nine simulated integration tests. These do not replace actual Foundry/PF1e 10.8 testing.


## About this project

The code for this module was written by AI. The idea, the planning and what it should do came from me (Gabriel), based on what I needed as a GM. I built it only for personal use in my own campaigns. Once I realized it could be useful to other GMs, I decided to release it completely free, at no cost.

Since it is a personal project, it may have bugs: please open an issue if you find one.
