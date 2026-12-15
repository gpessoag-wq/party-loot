# Party Loot v0.6.0 — Stability and Data Integrity

Supported target: Foundry VTT 11 / Pathfinder 1e system 10.8. All interface labels remain English. No new treasure probabilities or spreadsheet values were introduced.

## What changed

1. **PF1e schema validation before item creation or transfer:** physical inventory entries require a valid type, name, positive integer stack quantity, finite nonnegative numeric price and weight, and a properly structured description and resource data. When available, Foundry's native Item document constructor/validation runs as a second check before writing.
2. **Legacy weight repair:** the old generated `system.weight: 0` is now normalized to `system.weight: { value: 0 }` before being inserted into an Actor. Correctly structured native items retain their weight and any additional weight metadata.
3. **Quick editor fix:** the weight field now reads `system.weight.value` and writes a valid PF1e weight object. Previously it could accidentally reset a native item's weight to 0.
4. **Transfer safeguards:** unsupported types (spells, feats, classes, buffs, attacks) and malformed item data cannot be transferred as inventory. Invalid or empty stacks cannot be silently interpreted as one item. Transferring creates a validated destination document before touching the source item.
5. **Failure compensation:** if a Foundry document operation throws after a write, the module checks for its own destination copy via a unique operation marker and attempts to restore original quantities/source items. If recovery cannot complete, it shows a *DO NOT RETRY* error requiring a manual inventory inspection.
6. **Backup/restore validation:** checks every entry before creating a new restored stash. Legacy repairable fields are normalized; genuinely unsafe records cause an explicit rejection rather than a corrupted restored inventory.
7. **Compendium guard:** a mapping must point to a PF1e physical item. A spell or feat can no longer be mapped as a loot inventory record.
8. **GM diagnostic controls** under **Party Stash**:
   - **Check Stash:** read-only audit of stash physical-item schema, highlighting invalid records and legacy values.
   - **Check Party:** read-only audit of physical items on the linked player Actors; does not edit character sheets.
   - **Repair Legacy:** confirmation-protected, stash-only repair of fields that can be normalized unambiguously. It never edits player Actors.
9. **Data preservation:** existing tables, hyperlinks, world settings, stash Actor ID, history, claims, party roster, appearance, item data and guided sessions are not reset on update.

## Updating safely

1. Make a backup of your Foundry world, including Actors, Items and world settings.
2. Have players stop rolling loot and changing inventory. Shut down Foundry.
3. Replace the `Data/modules/party-loot` folder with the `party-loot` folder inside this ZIP.
4. Restart Foundry and open the module from Token Controls.
5. As GM, open **Party Stash → Check Stash** and **Check Party**. Review any warnings. Select **Repair Legacy** only if you have a world backup; it touches *the stash only*.
6. Create an expendable test Actor linked to the party and test a new potion, scroll, weapon and manual loot item, then try opening the test Actor's sheet, splitting a stack, undoing a transfer, and checking the same inventory after reopening the world.

## Known limitations

- Real Foundry v11.315 / PF1e 10.8 runtime tests are still required. Automated tests and Foundry API mocks do not fully reproduce PF1e's actual sheet preparation, inventory automation or third-party module hooks.
- Unresolved magic spells, special abilities, unusual materials and item value calculations still need GM review. Schema compatibility does not guarantee correct item mechanics.
- Some embedded Items may contain system-specific nested links or custom module flags not covered by basic physical item validation. Container contents should be checked manually.
- A failed action with *incomplete compensation* cannot be retried safely until the GM compares source and destination inventories.
- **Check Party** is intentionally read-only. Do not apply automatic bulk repair to player Actors without an individual backup and a reproducible validation scenario.
- Only a connected active GM client executes authoritative writes. The existing module socket model still assumes trusted connected users.

## Validation summary

- 24 test groups / 20,304 assertions on real character export shapes, schema normalization, malformed item fuzzing (30,000 variants), guided roll state machines (2,000 sessions), stack transfer and failure compensation.
- 9 integration scenarios through a simulated Foundry runtime: stash creation, manual item, edit, transfer, undo, GM audit, legacy repair, unsafe backup rejection, safe backup restore.
- Real-world actor regression: all 48 physical entries from the supplied broken Eldarion export remained intact after normalization; exactly one generated scroll required a weight repair.
- The supplied catalog is byte-for-byte identical to the v0.5.0 catalog.
