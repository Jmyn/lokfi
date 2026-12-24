import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { db } from '../../lib/db/db'
import type { DbPortfolioEventOverride, EventReviewKind, PortfolioEventType } from '../../lib/db/portfolioHistory'
import { securityKeyOf } from '../../lib/investments/events/normalizeEvents'
import {
  type Correction,
  type EffectiveEvent,
  type PortfolioEvents,
  removeCorrections,
  saveCorrections,
} from '../../lib/investments/events/portfolioEvents'
import { type QuestionGroup, groupQuestions, rawTypeOf } from '../../lib/investments/events/questionGroups'
import { type BridgeRow, type BridgeStatus, checkBalances } from '../../lib/investments/events/reconcileEvents'

const TYPE_LABELS: Record<PortfolioEventType, string> = {
  BUY: 'Buy',
  SELL: 'Sell',
  DIVIDEND: 'Dividend',
  DIVIDEND_TAX: 'Dividend tax',
  INTEREST: 'Interest',
  FEE: 'Fee',
  REBATE: 'Rebate',
  DEPOSIT: 'Deposit',
  WITHDRAWAL: 'Withdrawal',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  CURRENCY_EXCHANGE: 'Currency exchange',
  CORPORATE_ACTION: 'Corporate action',
  OPTION_ASSIGNMENT: 'Option assignment',
  OPTION_EXERCISE: 'Option exercise',
  OPTION_EXPIRY: 'Option expiry',
  UNKNOWN: 'Not classified',
}

const QUESTIONS: Record<EventReviewKind, string> = {
  unclassified: 'Lokfi does not know this kind of entry. Choose what it is.',
  possible_same_trade:
    'This trade and this cash entry look alike, but the amounts differ. Only the cash entry is counted until you decide.',
  no_cash_entry: 'Your broker lists no cash entry for this trade. The amount is calculated from its price and fee.',
  no_fill: 'There is a cash entry but no matching trade, so the number of units is not known.',
  unpaired_conversion: 'The other side of this currency exchange is missing or not clear.',
  unclear_option: 'Lokfi could not tell which contract or share trade this belongs to.',
  repeated_entry:
    'Your broker sent identical entries. They could be real repeats or copies for a linked account, so they are counted once.',
}

const SOURCE_NAMES: Record<string, string> = { tiger: 'Tiger', cdc: 'Crypto.com' }
const PAGE_SIZE = 50
const GROUP_PAGE_SIZE = 10

const number = (value: number, digits = 8) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
const money = (value: number | undefined, currency: string) =>
  value === undefined
    ? 'Unknown'
    : `${value < 0 ? '−' : ''}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`

const buttonClass =
  'text-sm px-3 py-1.5 rounded-full border transition-colors hover:border-amber-500 disabled:opacity-50 disabled:cursor-not-allowed'
const inputClass = 'text-sm px-2 py-1.5 rounded border bg-transparent w-full'
const border = { borderColor: 'var(--border)' }
const muted = 'text-gray-500 dark:text-gray-400'

export function ReviewTab({ portfolio }: { portfolio: PortfolioEvents | undefined }) {
  if (!portfolio) return null
  if (portfolio.events.length === 0 && portfolio.unusedOverrides.length === 0) {
    return <p className={`text-center py-12 ${muted}`}>No investment records yet. Sync your brokerage account first.</p>
  }
  return (
    <div className="space-y-8">
      <BalanceSection events={portfolio.events} />
      <EventSection portfolio={portfolio} />
    </div>
  )
}

// ── Balance check ───────────────────────────────────────────────────────────

const STATUS_TEXT: Record<BridgeStatus, string> = {
  matches: 'Matches',
  difference: 'Unexplained',
  expired: 'Option expired',
  unknown: 'Cannot check',
  not_covered: 'No cash entries available',
}

function BalanceSection({ events }: { events: EffectiveEvent[] }) {
  const [openingId, setOpeningId] = useState<string>()
  const [showAll, setShowAll] = useState(false)
  const check = useLiveQuery(() => checkBalances(db, events, openingId), [events, openingId])
  if (check === undefined) return null

  const open = check?.rows.filter((row) => row.status !== 'matches') ?? []
  const matching = check ? check.rows.length - open.length : 0
  const rows = showAll ? (check?.rows ?? []) : open
  const dateOnly = check && (check.opening.provisional || check.closing.provisional)

  return (
    <section>
      <h2 className="text-base font-semibold text-gray-900 dark:text-white mb-1">Balance check</h2>
      <p className={`text-sm mb-3 ${muted}`}>
        Starts from an earlier snapshot, adds every event since, and compares the result with what your broker reports.
      </p>
      {check === null ? (
        <p className="text-sm">This starts once Lokfi has two complete portfolio snapshots.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 mb-3 text-sm">
            <label className="flex items-center gap-2">
              From
              <select
                className="text-sm px-2 py-1 rounded border bg-transparent"
                style={border}
                value={check.opening.id}
                onChange={(e) => setOpeningId(e.target.value)}
              >
                {check.choices.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.capturedAt ? new Date(o.capturedAt).toLocaleString() : o.valuationDate}
                  </option>
                ))}
              </select>
            </label>
            <span>to {check.closing.capturedAt ? new Date(check.closing.capturedAt).toLocaleString() : ''}</span>
            <span className={muted}>
              {matching} of {check.rows.length} balances match
            </span>
            {matching > 0 && (
              <button className={buttonClass} style={border} onClick={() => setShowAll(!showAll)}>
                {showAll ? 'Hide matching' : 'Show all'}
              </button>
            )}
          </div>
          {rows.length > 0 && <BridgeTable rows={rows} />}
          {dateOnly && open.length > 0 && (
            <p className={`text-xs mt-2 ${muted}`}>
              One snapshot was taken while the US market was open. Cash entries carry only a date, so an entry of that
              day can fall on the wrong side and show up here until a later snapshot.
            </p>
          )}
        </>
      )}
    </section>
  )
}

function BridgeTable({ rows }: { rows: BridgeRow[] }) {
  const value = (row: BridgeRow, amount: number | undefined) =>
    row.kind === 'cash' ? money(amount, row.label) : amount === undefined ? 'Unknown' : number(amount)
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className={`border-b text-left text-xs ${muted}`} style={border}>
            <th className="py-2 pr-3">Balance</th>
            <th className="py-2 px-3 text-right">Start</th>
            <th className="py-2 px-3 text-right">Events</th>
            <th className="py-2 px-3 text-right">Broker now</th>
            <th className="py-2 px-3 text-right">Difference</th>
            <th className="py-2 pl-3">Result</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={[row.source, row.kind, row.segType, row.label].join('|')}
              className="border-b tabular-nums"
              style={border}
            >
              <td className="py-2 pr-3">
                {SOURCE_NAMES[row.source] ?? row.source}{' '}
                {row.kind === 'cash' ? `${row.label} cash${row.segType ? ` (${row.segType})` : ''}` : row.label}
              </td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.opening)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.change)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.closing)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.difference)}</td>
              <td
                className={`py-2 pl-3 whitespace-nowrap ${row.status === 'difference' ? 'text-red-600 dark:text-red-400' : ''}`}
              >
                {STATUS_TEXT[row.status]}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ── Events ──────────────────────────────────────────────────────────────────

type Filter = 'review' | 'corrected' | 'all'

interface Item {
  key: string
  events: EffectiveEvent[]
  /** Set while the events have open questions */
  group?: QuestionGroup
}

/** Runs one change at a time and keeps the message if it fails */
function useAction() {
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  async function act(action: () => Promise<void>) {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch {
      setError('This could not be saved. Please try again.')
    } finally {
      setBusy(false)
    }
  }
  return { act, busy, error }
}

/** Keeps earlier changes, so answering a new question does not undo them */
const answer = (event: EffectiveEvent, correction: Partial<Correction>) => ({
  event,
  correction: { changes: event.override?.changes ?? {}, note: event.override?.note, ...correction },
})

/** The answers besides editing, as button text for one event or a whole group */
function answersTo(
  kinds: EventReviewKind[],
  entries?: number
): Array<[label: string, decision?: Correction['decision']]> {
  const all = entries === undefined
  if (kinds.includes('possible_same_trade'))
    return all
      ? [
          ['Each pair is the same trade', 'same_trade'],
          ['Each pair is two trades', 'separate'],
        ]
      : [
          ['Same trade', 'same_trade'],
          ['Two separate trades', 'separate'],
        ]
  if (kinds.includes('repeated_entry'))
    return [[all ? 'Count each once' : 'Count once'], [all ? 'Count every entry' : `Count all ${entries}`, 'count_all']]
  if (kinds.length === 0 || kinds.includes('unclassified')) return []
  return [[all ? 'All look right' : 'Looks right']]
}

function groupBatches(events: EffectiveEvent[]): Item[] {
  const batches = new Map<string, Item>()
  for (const event of events) {
    if (!event.override) continue
    const key = event.override.batchId ?? event.id
    const batch = batches.get(key)
    if (batch) batch.events.push(event)
    else batches.set(key, { key, events: [event] })
  }
  return [...batches.values()]
}

function GroupCard({ item: { events, group } }: { item: Item }) {
  const { act, busy, error } = useAction()
  const [limit, setLimit] = useState(0)
  const [type, setType] = useState<PortfolioEventType | ''>('')
  const kinds = group?.kinds ?? []
  const names = [...new Set(events.map((event) => TYPE_LABELS[event.type]))]
  const dates = events.map((event) => event.occurredAt.slice(0, 10)).sort()
  const save = (correction: Partial<Correction>) =>
    act(() =>
      saveCorrections(
        db,
        events.map((event) => answer(event, correction))
      )
    )
  const saveType = (type: PortfolioEventType) =>
    act(() =>
      saveCorrections(
        db,
        events.map((event) => answer(event, { changes: { ...event.override?.changes, type } }))
      )
    )

  return (
    <li
      className="p-4 rounded-xl border"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="font-medium text-gray-900 dark:text-white">
          {names.length <= 2 ? names.join(' and ') : 'Several types'}
          {group?.rawType ? `: ${group.rawType}` : ''}
        </span>
        <span className="tabular-nums">{number(events.length)} events</span>
      </div>
      <p className={`text-xs mt-1 ${muted}`}>
        {dates[0]} to {dates.at(-1)}, {SOURCE_NAMES[events[0].source] ?? events[0].source}
        {group ? '' : ', answered together'}
      </p>
      {kinds.map((kind) => (
        <p key={kind} className="text-sm mt-3">
          {QUESTIONS[kind]}
        </p>
      ))}
      <div className="flex flex-wrap items-center gap-2 mt-3">
        {answersTo(kinds).map(([label, decision]) => (
          <button
            key={label}
            className={buttonClass}
            style={border}
            disabled={busy}
            onClick={() => save(decision ? { decision } : {})}
          >
            {label}
          </button>
        ))}
        {kinds.includes('unclassified') && (
          <>
            <select
              aria-label="Type for all"
              className="text-sm px-2 py-1.5 rounded border bg-transparent"
              style={border}
              value={type}
              onChange={(e) => setType(e.target.value as PortfolioEventType)}
            >
              <option value="">Choose a type</option>
              <TypeOptions />
            </select>
            <button
              className={buttonClass}
              style={border}
              disabled={busy || !type}
              onClick={() => type && saveType(type)}
            >
              Set for all {number(events.length)}
            </button>
          </>
        )}
        {!group && (
          <button
            className={buttonClass}
            style={border}
            disabled={busy}
            onClick={() =>
              act(() =>
                removeCorrections(
                  db,
                  events.flatMap(({ override }) => override ?? [])
                )
              )
            }
          >
            Undo all {number(events.length)}
          </button>
        )}
        <button className={buttonClass} style={border} onClick={() => setLimit(limit ? 0 : GROUP_PAGE_SIZE)}>
          {limit ? 'Hide events' : 'Show events'}
        </button>
      </div>
      {error && <p className="text-sm mt-2 text-red-600 dark:text-red-400">{error}</p>}
      {limit > 0 && (
        <ul className="space-y-3 mt-4">
          {events.slice(0, limit).map((event) => (
            <EventCard key={event.id} event={event} />
          ))}
        </ul>
      )}
      {limit > 0 && events.length > limit && (
        <button className={`mt-4 ${buttonClass}`} style={border} onClick={() => setLimit(limit + GROUP_PAGE_SIZE)}>
          Show more
        </button>
      )}
    </li>
  )
}

const TypeOptions = () =>
  Object.entries(TYPE_LABELS).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ))

function EventSection({ portfolio: { events, unusedOverrides } }: { portfolio: PortfolioEvents }) {
  const [filter, setFilter] = useState<Filter>('review')
  const [limit, setLimit] = useState(PAGE_SIZE)
  // Events that one answer covers are one item, and so are answers that were given together.
  const lists: Record<Filter, Item[]> = {
    review: groupQuestions(events).map((group) => ({ key: group.key, events: group.events, group })),
    corrected: groupBatches(events),
    all: events.map((event) => ({ key: event.id, events: [event] })),
  }
  const labels: Record<Filter, string> = { review: 'To review', corrected: 'Answered', all: 'All events' }
  const shown = lists[filter]

  return (
    <section>
      <h2 className="text-base font-semibold text-gray-900 dark:text-white mb-1">Events</h2>
      <p className={`text-sm mb-3 ${muted}`}>
        Each trade, payment and transfer once, put together from your broker's records. Your answers are kept when you
        sync, and your broker's records are never changed.
      </p>
      <div className="flex flex-wrap gap-2 mb-4">
        {(Object.keys(labels) as Filter[]).map((key) => (
          <button
            key={key}
            aria-pressed={filter === key}
            className={buttonClass}
            style={filter === key ? { borderColor: 'var(--accent)', backgroundColor: 'var(--accent-subtle)' } : border}
            onClick={() => {
              setFilter(key)
              setLimit(PAGE_SIZE)
            }}
          >
            {labels[key]} ({lists[key].length + (key === 'corrected' ? unusedOverrides.length : 0)})
          </button>
        ))}
      </div>
      {filter === 'review' && shown.length === 0 && <p className="text-sm">Nothing needs your attention.</p>}
      <ul className="space-y-3">
        {shown
          .slice(0, limit)
          .map((item) =>
            item.events.length === 1 ? (
              <EventCard key={item.events[0].id} event={item.events[0]} />
            ) : (
              <GroupCard key={item.key} item={item} />
            )
          )}
        {filter === 'corrected' &&
          unusedOverrides.map((override) => <UnusedAnswer key={override.id} override={override} />)}
      </ul>
      {shown.length > limit && (
        <button className={`mt-4 ${buttonClass}`} style={border} onClick={() => setLimit(limit + PAGE_SIZE)}>
          Show more
        </button>
      )}
    </section>
  )
}

function UnusedAnswer({ override }: { override: DbPortfolioEventOverride }) {
  return (
    <li className="p-4 rounded-xl border flex items-center justify-between gap-3 text-sm" style={border}>
      <span>
        An answer from {new Date(override.createdAt).toLocaleDateString()} is for a record that is not saved in Lokfi
        now. It applies again if the record comes back.{override.note ? ` Note: ${override.note}` : ''}
      </span>
      <button className={buttonClass} style={border} onClick={() => removeCorrections(db, [override])}>
        Remove
      </button>
    </li>
  )
}

function EventCard({ event }: { event: EffectiveEvent }) {
  const [editing, setEditing] = useState(false)
  const { act, busy, error } = useAction()
  const kinds = new Set(event.review?.map(({ kind }) => kind))
  const rawType = rawTypeOf(event)
  const repeats = event.records.reduce(
    (count, { record }) => count + (('repeatIds' in record && record.repeatIds?.length) || 0),
    0
  )

  const save = (correction: Partial<Correction>) =>
    act(async () => {
      await saveCorrections(db, [answer(event, correction)])
      setEditing(false)
    })
  const button = (label: string, onClick: () => void) => (
    <button key={label} className={buttonClass} style={border} disabled={busy} onClick={onClick}>
      {label}
    </button>
  )

  return (
    <li
      className="p-4 rounded-xl border"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="font-medium text-gray-900 dark:text-white">
          {TYPE_LABELS[event.type]}
          {event.type === 'UNKNOWN' && rawType ? `: ${rawType}` : ''} {event.identifier ?? event.symbol ?? ''}
        </span>
        <span className="tabular-nums">
          {event.quantity !== undefined && <span className={`mr-4 ${muted}`}>{number(event.quantity)} units</span>}
          {event.amountSource === 'estimate' ? 'about ' : ''}
          {money(event.netAmount, event.currency)}
        </span>
      </div>
      <p className={`text-xs mt-1 ${muted}`}>
        {event.occurredAt.slice(0, 10)}, {SOURCE_NAMES[event.source] ?? event.source}
        {event.fees !== undefined && event.type !== 'FEE'
          ? `, including ${money(event.fees, event.currency)} fees`
          : ''}
      </p>

      {[...kinds].map((kind) => (
        <p key={kind} className="text-sm mt-3">
          {QUESTIONS[kind]}
        </p>
      ))}

      <details className="mt-3 text-sm">
        <summary className={`cursor-pointer ${muted}`}>
          Broker records ({event.records.length + (kinds.has('possible_same_trade') ? 1 : 0)})
        </summary>
        <ul className="mt-2 space-y-1">
          {event.records.map((entry) => (
            <li key={entry.record.id}>{describeRecord(entry)}</li>
          ))}
          {event.review?.map(({ record }) => record && <OtherRecord key={record.recordId} {...record} />)}
          {repeats > 0 && <li>Sent {repeats + 1} times</li>}
        </ul>
      </details>

      {event.override && (
        <p className={`text-xs mt-3 ${muted}`}>
          {Object.keys(event.override.changes).length > 0 ? 'Changed' : 'Checked'} by you on{' '}
          {new Date(event.override.createdAt).toLocaleDateString()}
          {event.override.note ? `: ${event.override.note}` : ''}
        </p>
      )}

      {editing ? (
        <EditForm event={event} busy={busy} onSave={save} onCancel={() => setEditing(false)} />
      ) : (
        <div className="flex flex-wrap gap-2 mt-3">
          {answersTo([...kinds], repeats + 1).map(([label, decision]) =>
            button(label, () => save(decision ? { decision } : {}))
          )}
          {button('Edit', () => setEditing(true))}
          {event.override && button('Undo', () => act(() => removeCorrections(db, [event.override!])))}
        </div>
      )}
      {error && <p className="text-sm mt-2 text-red-600 dark:text-red-400">{error}</p>}
    </li>
  )
}

function OtherRecord({ recordTable, recordId }: { recordTable: string; recordId: string }) {
  const entry = useLiveQuery(async (): Promise<EffectiveEvent['records'][number] | undefined> => {
    if (recordTable === 'brokerageTransactions') {
      const record = await db.brokerageTransactions.get(recordId)
      return record && { recordTable: 'brokerageTransactions', record }
    }
    const record = await db.brokerageFundDetails.get(recordId)
    return record && { recordTable: 'brokerageFundDetails', record }
  }, [recordTable, recordId])
  return entry ? <li>{describeRecord(entry)}</li> : null
}

function describeRecord(entry: EffectiveEvent['records'][number]): string {
  if (entry.recordTable === 'brokerageTransactions') {
    const { action, quantity, symbol, identifier, price, currency, commission, executedAt } = entry.record
    const fee = commission ? `, fee ${money(commission, currency)}` : ''
    return `Trade: ${action} ${number(quantity)} ${identifier ?? symbol} at ${number(price)} ${currency}${fee}, ${new Date(executedAt).toLocaleString()}`
  }
  const { rawType, symbol, amount, currency, businessDate } = entry.record
  return `Cash entry: ${rawType}${symbol ? ` ${symbol}` : ''}, ${money(amount, currency)}, ${businessDate.slice(0, 10)}`
}

function EditForm({
  event,
  busy,
  onSave,
  onCancel,
}: {
  event: EffectiveEvent
  busy: boolean
  onSave: (correction: Partial<Correction>) => void
  onCancel: () => void
}) {
  const [type, setType] = useState(event.type)
  const [quantity, setQuantity] = useState(event.quantity?.toString() ?? '')
  const [netAmount, setNetAmount] = useState(event.netAmount?.toString() ?? '')
  const [note, setNote] = useState(event.override?.note ?? '')
  const valid = [quantity, netAmount].every((text) => text.trim() === '' || Number.isFinite(Number(text)))

  function submit() {
    const { original } = event
    const changes: Correction['changes'] = {}
    if (type !== original.type) changes.type = type
    // An emptied field goes back to the broker's value
    if (quantity.trim() !== '' && Number(quantity) !== original.quantity) {
      changes.quantity = Number(quantity)
      if (!original.securityKey && original.symbol) {
        changes.securityKey = securityKeyOf(original.symbol)
        changes.secType = 'STK'
      }
    }
    if (netAmount.trim() !== '' && Number(netAmount) !== original.netAmount) changes.netAmount = Number(netAmount)
    onSave({ changes, note: note.trim() || undefined })
  }

  return (
    <form
      className="mt-3 grid gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (valid) submit()
      }}
    >
      <label className="text-xs space-y-1">
        <span>Type</span>
        <select
          className={inputClass}
          style={border}
          value={type}
          onChange={(e) => setType(e.target.value as PortfolioEventType)}
        >
          <TypeOptions />
        </select>
      </label>
      <label className="text-xs space-y-1">
        <span>Cash in {event.currency}, negative if paid</span>
        <input
          className={inputClass}
          style={border}
          inputMode="decimal"
          value={netAmount}
          onChange={(e) => setNetAmount(e.target.value)}
        />
      </label>
      {(event.symbol || event.securityKey) && (
        <label className="text-xs space-y-1">
          <span>Units of {event.identifier ?? event.symbol}, negative if they left</span>
          <input
            className={inputClass}
            style={border}
            inputMode="decimal"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
          />
        </label>
      )}
      <label className="text-xs space-y-1">
        <span>Note</span>
        <input className={inputClass} style={border} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" className={buttonClass} style={border} disabled={busy || !valid}>
          Save
        </button>
        <button type="button" className={buttonClass} style={border} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}
