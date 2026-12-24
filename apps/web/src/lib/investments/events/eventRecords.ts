import type { BrokerageFundDetail, BrokerageTransaction } from '@lokfi/brokerage-core'
import { fundDetailKey, transactionKey } from '../../brokerage/record-keys'
import type { RecordRef } from '../../db/portfolioHistory'

export const refId = ({ recordTable, recordId }: RecordRef) => `${recordTable}|${recordId}`

/**
 * Finds the stored record that a correction was made for: by ID, or by content
 * if the broker has renumbered it and only one stored record fits.
 */
export function recordFinder(fills: BrokerageTransaction[], details: BrokerageFundDetail[]) {
  const ids = new Set<string>()
  const byKey = new Map<string, RecordRef[]>()
  const add = (ref: RecordRef, key: string) => {
    ids.add(refId(ref))
    const full = `${ref.recordTable}|${key}`
    byKey.set(full, [...(byKey.get(full) ?? []), ref])
  }
  for (const fill of fills) add({ recordTable: 'brokerageTransactions', recordId: fill.id }, transactionKey(fill))
  for (const d of details) add({ recordTable: 'brokerageFundDetails', recordId: d.id }, fundDetailKey(d))

  return ({ recordTable, recordId, key }: RecordRef & { key: string }): RecordRef | undefined => {
    if (ids.has(refId({ recordTable, recordId }))) return { recordTable, recordId }
    const same = byKey.get(`${recordTable}|${key}`) ?? []
    return same.length === 1 ? same[0] : undefined
  }
}
