import { db } from '../../lib/db/db'

export function assignManualCategory(ids: string[], categoryId: string | undefined) {
  return db.transaction('rw', db.categories, db.transactions, async () => {
    if (categoryId && !(await db.categories.get(categoryId))) return false
    // Update only surviving rows if another tab deleted one after selection.
    await db.transactions.bulkUpdate(ids.map((key) => ({ key, changes: { manualCategory: categoryId } })))
    return true
  })
}
