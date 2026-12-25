/**
 * Stores normalized events and the user's corrections to them.
 *
 * Events are derived: they can be thrown away and rebuilt from the broker
 * records at any time. Overrides are the user's own input and are only ever
 * changed by the user.
 */
import type { BrokerageFundDetail, BrokerageTransaction } from '@lokfi/brokerage-core'
import { fundDetailKey, transactionKey } from '../../brokerage/record-keys'
import { getBackupRestoreRevision } from '../../db/backup'
import type { LokfiDatabase } from '../../db/db'
import type {
  DbPortfolioEvent,
  DbPortfolioEventLink,
  DbPortfolioEventOverride,
  EntryRepeats,
  RecordRef,
} from '../../db/portfolioHistory'
import { recordFinder, refId } from './eventRecords'
import { EVENT_RULES_VERSION, LEDGER_SEGMENT, type LedgerBalance, normalizeEvents } from './normalizeEvents'

const stateKey = (source: string) => `portfolio-events:${source}`

/** Call in the transaction that changes a source's records, so an interruption cannot leave old events unnoticed. */
export async function markEventsOutdated(db: LokfiDatabase, source: string): Promise<void> {
  await db.settings.delete(stateKey(source))
}

/**
 * Rebuild the events of every source whose records, or Lokfi's rules, changed
 * since the last time. Never throws: a failure leaves the source outdated, so
 * the next sync or visit tries again, and the broker data stays usable.
 */
export async function refreshPortfolioEvents(db: LokfiDatabase): Promise<void> {
  try {
    const tables = [db.brokerageTransactions, db.brokerageFundDetails, db.portfolioEvents]
    const names = await Promise.all(tables.map((table) => table.orderBy('source').uniqueKeys()))
    const current = await currentState(db)
    for (const source of new Set(names.flat() as string[])) {
      if ((await db.settings.get(stateKey(source)))?.value !== current) await rebuildEvents(db, source)
    }
  } catch (error) {
    console.error('[portfolio-events] Could not rebuild events:', error)
  }
}

/** Events are up to date for these rules, this restored backup and these balances */
async function currentState(db: LokfiDatabase): Promise<string> {
  const latest = await db.portfolioObservations
    .orderBy('capturedAt')
    .reverse()
    .filter(({ status }) => status === 'complete')
    .first()
  return [EVENT_RULES_VERSION, await getBackupRestoreRevision(db), latest?.id ?? ''].join('|')
}

/** Cash in complete snapshots, for the segment that the ledger covers */
export async function readLedgerBalances(db: LokfiDatabase): Promise<LedgerBalance[]> {
  const observations = await db.portfolioObservations.where('status').equals('complete').toArray()
  const dates = new Map(observations.map(({ id, valuationDate }) => [id, valuationDate]))
  const rows = await db.portfolioObservationCash
    .where('observationId')
    .anyOf([...dates.keys()])
    .toArray()
  return rows.flatMap(({ observationId, source, segType, currency, balance }) =>
    segType === LEDGER_SEGMENT && balance !== undefined
      ? [{ source, currency, date: dates.get(observationId) ?? '', amount: balance }]
      : []
  )
}

/** Replace a source's events in one transaction. Rows that did not change are not written. */
export async function rebuildEvents(db: LokfiDatabase, source: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.brokerageTransactions,
      db.brokerageFundDetails,
      db.portfolioEvents,
      db.portfolioEventLinks,
      db.portfolioEventOverrides,
      db.portfolioObservations,
      db.portfolioObservationCash,
      db.settings,
    ],
    async () => {
      const { events, links } = normalizeEvents({
        transactions: await db.brokerageTransactions.where('source').equals(source).toArray(),
        fundDetails: await db.brokerageFundDetails.where('source').equals(source).toArray(),
        overrides: await db.portfolioEventOverrides.toArray(),
        balances: await readLedgerBalances(db),
      })

      const storedEvents = await db.portfolioEvents.where('source').equals(source).toArray()
      const storedLinks = await db.portfolioEventLinks
        .where('eventId')
        .anyOf(storedEvents.map((event) => event.id))
        .toArray()
      const linkId = (link: DbPortfolioEventLink) => `${link.eventId}|${refId(link)}`
      const linkKey = (link: DbPortfolioEventLink) => [link.eventId, link.recordTable, link.recordId]

      const eventIds = new Set(events.map((event) => event.id))
      const linkIds = new Set(links.map(linkId))
      const before = new Map(storedEvents.map((event) => [event.id, JSON.stringify(event)]))
      const linksBefore = new Map(storedLinks.map((link) => [linkId(link), JSON.stringify(link.repeats)]))

      await db.portfolioEvents.bulkDelete([...before.keys()].filter((id) => !eventIds.has(id)))
      await db.portfolioEventLinks.bulkDelete(storedLinks.filter((l) => !linkIds.has(linkId(l))).map(linkKey) as never)
      await db.portfolioEvents.bulkPut(events.filter((event) => before.get(event.id) !== JSON.stringify(event)))
      await db.portfolioEventLinks.bulkPut(
        links.filter((l) => !linksBefore.has(linkId(l)) || linksBefore.get(linkId(l)) !== JSON.stringify(l.repeats))
      )
      await db.settings.put({ key: stateKey(source), value: await currentState(db) })
    }
  )
}

/** An event as it counts, with the user's corrections applied */
export interface EffectiveEvent extends DbPortfolioEvent {
  override?: DbPortfolioEventOverride
  /** The event before corrections */
  original: DbPortfolioEvent
  records: EventRecord[]
  /** Records of other events that may belong to this one, which is an open question */
  candidates: EventRecord[]
}

export type EventRecord =
  | { recordTable: 'brokerageTransactions'; record: BrokerageTransaction }
  | { recordTable: 'brokerageFundDetails'; record: BrokerageFundDetail; repeats?: EntryRepeats }

export interface PortfolioEvents {
  /** Newest first */
  events: EffectiveEvent[]
  /** Corrections whose records are no longer stored */
  unusedOverrides: DbPortfolioEventOverride[]
}

/** Read all events with corrections applied. Later issues should use this, not the table. */
export async function loadPortfolioEvents(db: LokfiDatabase): Promise<PortfolioEvents> {
  return db.transaction(
    'r',
    [
      db.brokerageTransactions,
      db.brokerageFundDetails,
      db.portfolioEvents,
      db.portfolioEventLinks,
      db.portfolioEventOverrides,
    ],
    async () => {
      const [fills, details, events, links, overrides] = await Promise.all([
        db.brokerageTransactions.toArray(),
        db.brokerageFundDetails.toArray(),
        db.portfolioEvents.toArray(),
        db.portfolioEventLinks.toArray(),
        db.portfolioEventOverrides.toArray(),
      ])
      return applyOverrides(events, links, overrides, fills, details)
    }
  )
}

export function applyOverrides(
  events: DbPortfolioEvent[],
  links: DbPortfolioEventLink[],
  overrides: DbPortfolioEventOverride[],
  fills: BrokerageTransaction[],
  details: BrokerageFundDetail[]
): PortfolioEvents {
  const find = recordFinder(fills, details)
  const eventIds = new Set(events.map((event) => event.id))
  const eventOfRecord = new Map(links.map((link) => [refId(link), link.eventId]))

  const overrideOf = new Map<string, DbPortfolioEventOverride>()
  const unusedOverrides: DbPortfolioEventOverride[] = []
  for (const override of [...overrides].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    // The event ID comes from a record ID, and a broker can renumber its records.
    const moved = (override.records ?? [])
      .map(find)
      .map((ref) => ref && eventOfRecord.get(refId(ref)))
      .find((id) => id !== undefined)
    const eventId = eventIds.has(override.eventId) ? override.eventId : moved
    if (eventId) overrideOf.set(eventId, override)
    else unusedOverrides.push(override)
  }

  const fillById = new Map(fills.map((row) => [row.id, row]))
  const detailById = new Map(details.map((row) => [row.id, row]))
  const recordOf = ({ recordTable, recordId, repeats }: RecordRef & { repeats?: EntryRepeats }): EventRecord[] => {
    if (recordTable === 'brokerageTransactions') {
      const record = fillById.get(recordId)
      return record ? [{ recordTable, record }] : []
    }
    const record = detailById.get(recordId)
    return record ? [{ recordTable, record, ...(repeats && { repeats }) }] : []
  }
  const recordsOf = new Map<string, EventRecord[]>()
  for (const link of links) {
    recordsOf.set(link.eventId, [...(recordsOf.get(link.eventId) ?? []), ...recordOf(link)])
  }

  const effective = events.map((event): EffectiveEvent => {
    const override = overrideOf.get(event.id)
    const lastMove = [...(event.cashMoves ?? [])].sort((a, b) => a.at.localeCompare(b.at)).at(-1)
    const amount = override?.changes.netAmount
    const review = event.review?.filter(({ kind }) => !override?.reviewed?.includes(kind))
    return {
      ...event,
      ...override?.changes,
      // The user gives one amount, so it cannot be split over several days.
      ...(lastMove && amount !== undefined ? { cashMoves: [{ at: lastMove.at, amount }] } : {}),
      review: review?.length ? review : undefined,
      override,
      original: event,
      records: recordsOf.get(event.id) ?? [],
      candidates: (review ?? []).flatMap(({ record }) => (record ? recordOf(record) : [])),
    }
  })
  effective.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id))
  return { events: effective, unusedOverrides }
}

export type Correction = Pick<DbPortfolioEventOverride, 'changes' | 'decision' | 'note'>

/** Save a correction, or confirm the event as it is when nothing is changed. Replaces an earlier one. */
export function saveCorrection(db: LokfiDatabase, event: EffectiveEvent, correction: Correction): Promise<void> {
  return saveCorrections(db, [{ event, correction }])
}

/** Save several corrections together: all of them, or none if one fails. */
export async function saveCorrections(
  db: LokfiDatabase,
  answers: Array<{ event: EffectiveEvent; correction: Correction }>
): Promise<void> {
  const batchId = answers.length > 1 ? crypto.randomUUID() : undefined
  const createdAt = new Date().toISOString()
  await db.transaction('rw', correctionTables(db), async () => {
    const overrides = await Promise.all(
      answers.map(async ({ event, correction }): Promise<DbPortfolioEventOverride> => {
        const records: LinkedRecord[] = event.records.map((entry) =>
          entry.recordTable === 'brokerageTransactions'
            ? { recordTable: entry.recordTable, recordId: entry.record.id, key: transactionKey(entry.record) }
            : { recordTable: entry.recordTable, recordId: entry.record.id, key: fundDetailKey(entry.record) }
        )
        const others = (event.original.review ?? []).flatMap(({ record }) => (record ? [record] : []))
        for (const ref of others) records.push({ ...ref, key: await keyOfRecord(db, ref) })
        const { changes, decision = event.override?.decision, note } = correction
        return {
          id: event.override?.id ?? crypto.randomUUID(),
          eventId: event.id,
          changes,
          ...(decision ? { decision } : {}),
          ...(note ? { note } : {}),
          reviewed: [
            ...new Set([...(event.override?.reviewed ?? []), ...(event.original.review ?? []).map(({ kind }) => kind)]),
          ],
          records: mergeRecords(event.override?.records ?? [], records),
          ...(batchId ? { batchId } : {}),
          createdAt,
        }
      })
    )
    await db.portfolioEventOverrides.bulkPut(overrides)
    const changed = answers.filter((_, i) => overrides[i].decision).map(({ event }) => event.source)
    for (const source of new Set(changed)) await rebuildEvents(db, source)
  })
}

/** Undo: the events go back to what the broker's records say. */
export async function removeCorrections(db: LokfiDatabase, overrides: DbPortfolioEventOverride[]): Promise<void> {
  await db.transaction('rw', correctionTables(db), async () => {
    await db.portfolioEventOverrides.bulkDelete(overrides.map(({ id }) => id))
    if (!overrides.some(({ decision }) => decision)) return
    for (const source of await db.portfolioEvents.orderBy('source').uniqueKeys())
      await rebuildEvents(db, String(source))
  })
}

const correctionTables = (db: LokfiDatabase) => [
  db.brokerageTransactions,
  db.brokerageFundDetails,
  db.portfolioEvents,
  db.portfolioEventLinks,
  db.portfolioEventOverrides,
  db.portfolioObservations,
  db.portfolioObservationCash,
  db.settings,
]

async function keyOfRecord(db: LokfiDatabase, { recordTable, recordId }: RecordRef): Promise<string> {
  if (recordTable === 'brokerageTransactions') {
    const record = await db.brokerageTransactions.get(recordId)
    return record ? transactionKey(record) : ''
  }
  const record = await db.brokerageFundDetails.get(recordId)
  return record ? fundDetailKey(record) : ''
}

type LinkedRecord = NonNullable<DbPortfolioEventOverride['records']>[number]

function mergeRecords(a: LinkedRecord[], b: LinkedRecord[]): LinkedRecord[] {
  return [...new Map([...a, ...b].map((record) => [refId(record), record])).values()]
}
