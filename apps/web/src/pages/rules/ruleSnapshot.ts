import { getBackupRestoreRevision } from '../../lib/db/backup'
import { type DbRule, db } from '../../lib/db/db'

export class StaleRuleError extends Error {}

// Run inside the write transaction so a restore or edit cannot interleave with the mutation.
export async function checkRuleSnapshot(backupRevision: string | null, original?: DbRule) {
  if ((await getBackupRestoreRevision(db)) !== backupRevision) {
    throw new StaleRuleError('A backup was restored. Review the current rules and try again.')
  }
  if (original) {
    const current = await db.rules.get(original.id)
    // Saving an unchanged rule can reorder its object keys.
    if (
      !current ||
      current.name !== original.name ||
      current.category !== original.category ||
      current.priority !== original.priority ||
      current.createdAt !== original.createdAt ||
      current.conditions.length !== original.conditions.length ||
      current.conditions.some(({ field, operation, value }, index) => {
        const previous = original.conditions[index]
        return (
          field !== previous.field ||
          operation !== previous.operation ||
          JSON.stringify(value) !== JSON.stringify(previous.value)
        )
      })
    ) {
      throw new StaleRuleError('This rule was changed or deleted. Review the current rules and try again.')
    }
  }
}
