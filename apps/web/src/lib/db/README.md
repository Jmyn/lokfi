# Database

## Changing the schema

1. Add a new `this.version(n)` in `db.ts`, above every released version. Dexie skips an upgrade whose number is below the version a user already has, so only one schema change should be in review at a time.
2. In the same change, add new tables to `TABLES_ADDED_IN` in `backup.ts` under a new backup version. Export, validation and restore follow from it. `backup.db.test.ts` fails if a table is missing there.
3. Add rows for the new tables to `src/test/syntheticProfile.ts`.

An older build cannot open an upgraded database. `UpgradeGate` therefore offers a backup before the first upgrade, in the format of the version the user is coming from.

`portfolioHistory.ts` describes the event and observation tables, and `strategyRecords.ts` the strategy tables. Fields without an index can be added there without a new version.

## Code snippet to query indexedDB

In browser console, example to query unique rawTypes in `brokerageFundDetails` table

```javascript
const req = indexedDB.open('lokfi')
req.onsuccess = () => {
  const db = req.result
  const tx = db.transaction('brokerageFundDetails', 'readonly')
  const store = tx.objectStore('brokerageFundDetails')
  const all = store.getAll()
  all.onsuccess = () => {
    const rawTypes = [...new Set(all.result.map(fd => fd.rawType).filter(Boolean))]
    console.table(rawTypes.map(t => ({ rawType: t })))
    console.log(`Total records: ${all.result.length}, unique rawTypes: ${rawTypes.length}`)
  }
}
req.onerror = () => console.error('Failed to open IndexedDB')
```
