The Kharpandi canteen's old POS (tablet R9ZX807EMTK, copied 10 Dec 2026 18:40), ready for the PMS:
10,333 bills (21 Jan - 10 Dec 2026, Nu 2,377,465.91), the menu (95 dishes) and 45 photos.
No customer names or phones: every bill is "Walk-in Customer".

On the hotel computer, after pulling, in the back_end folder:

1. Dry run (writes nothing):

   npx tsx scripts/import-old-pos.ts ../pos_imports/kharpandi-2026-12-10/pms-import.json ../pos_imports/kharpandi-2026-12-10/photos --outlet "Kharpandi canteen" --till-prefix OLDK --till-name "Old POS (Kharpandi)" --service-charge-bp 0

   Its first line must read: database legphel_PMS · outlet OUT-... Kharpandi canteen · the old bills
   under till prefix OLDK ("Old POS (Kharpandi)") · service charge 0%
   and then: bills: 10333 in the file, 0 already in the PMS, 10333 to add.
   If the outlet has another name there, the script lists the outlets: use the name it shows.

2. The same command with --commit at the end. It can be run again: bills already there are skipped.

3. If the canteen changed its menu on the tablet since 10 Dec, send the menu again from the tablet:
   the import puts back the menu as it was that day.
