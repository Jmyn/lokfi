import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { db } from '../../lib/db/db'
import type { DbPortfolioEventOverride, PortfolioEventType } from '../../lib/db/portfolioHistory'
import { securityKeyOf } from '../../lib/investments/events/normalizeEvents'
import {
  type Correction,
  type EffectiveEvent,
  type EventRecord,
  type PortfolioEvents,
  removeCorrections,
  saveCorrections,
} from '../../lib/investments/events/portfolioEvents'
import { type QuestionGroup, groupQuestions, rawTypeOf } from '../../lib/investments/events/questionGroups'
import {
  type BridgeRow,
  type BridgeStatus,
  type ObservedDifference,
  checkBalances,
} from '../../lib/investments/events/reconcileEvents'
import {
  type Answer,
  type Question,
  describeRepeats,
  groupQuestionOf,
  questionsOf,
} from '../../lib/investments/events/reviewQuestions'
import { SOURCE_NAMES, TYPE_LABELS, border, buttonClass, inputClass, money, muted, number } from './investmentUi'

const PAGE_SIZE = 50
const GROUP_PAGE_SIZE = 10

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

const TIMING_TEXT = { timing: 'Timing, confirmed', possible_timing: 'Possibly timing' }
const statusText = ({ status, timing }: BridgeRow) =>
  status === 'difference' && timing ? TIMING_TEXT[timing.status] : STATUS_TEXT[status]

const balanceName = ({ source, kind, label, segType }: Pick<BridgeRow, 'source' | 'kind' | 'label' | 'segType'>) =>
  `${SOURCE_NAMES[source] ?? source} ${kind === 'cash' ? `${label} cash${segType ? ` (${segType})` : ''}` : label}`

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
          <Differences differences={check.differences} events={events} />
        </>
      )}
    </section>
  )
}

/** What the events did not explain in any snapshot, so that a later sync does not hide it */
function Differences({ differences, events }: { differences: ObservedDifference[]; events: EffectiveEvent[] }) {
  const [showSettled, setShowSettled] = useState(false)
  const [limit, setLimit] = useState(GROUP_PAGE_SIZE)
  if (differences.length === 0) return null
  const open = differences.filter(({ status }) => status !== 'timing')
  const settled = differences.length - open.length
  const shown = showSettled ? differences : open
  const eventOf = new Map(events.map((event) => [event.id, event]))

  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Differences in all snapshots</h3>
        {settled > 0 && (
          <button className={buttonClass} style={border} onClick={() => setShowSettled(!showSettled)}>
            {showSettled ? 'Hide' : 'Show'} {number(settled)} explained by timing
          </button>
        )}
      </div>
      {shown.length === 0 && <p className="text-sm">None are open.</p>}
      <ul className="space-y-3">
        {shown.slice(0, limit).map((difference) => (
          <DifferenceItem
            key={[balanceName(difference), difference.firstSeen.id].join('|')}
            difference={difference}
            events={difference.eventIds.flatMap((id) => eventOf.get(id) ?? [])}
          />
        ))}
      </ul>
      {shown.length > limit && (
        <button className={`mt-3 ${buttonClass}`} style={border} onClick={() => setLimit(limit + GROUP_PAGE_SIZE)}>
          Show more
        </button>
      )}
    </div>
  )
}

function DifferenceItem({ difference, events }: { difference: ObservedDifference; events: EffectiveEvent[] }) {
  const { kind, label, amount, status, lastMatched, firstSeen, matchedAgain, isExact } = difference
  const size = kind === 'cash' ? money(Math.abs(amount), label) : `${number(Math.abs(amount))} units`
  const explanation = {
    timing: 'The cash moved on another day than your broker dated these entries. Each counts once.',
    possible_timing: 'These entries have the same amount, but no snapshot confirms that they are the reason.',
    unexplained: matchedAgain
      ? 'No entry explains it.'
      : 'No entry explains it. One may be missing or have the wrong type or amount.',
  }[status]
  return (
    <li className="text-sm border-b pb-3" style={border}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <span className="font-medium text-gray-900 dark:text-white">
          {balanceName(difference)}: {size} {amount > 0 ? 'more' : 'less'} than expected
        </span>
        <span className={status === 'unexplained' ? 'text-red-600 dark:text-red-400' : ''}>
          {status === 'unexplained' ? STATUS_TEXT.difference : TIMING_TEXT[status]}
        </span>
      </div>
      <p className={`text-xs mt-0.5 ${muted}`}>
        First seen in the snapshot for {firstSeen.valuationDate}
        {lastMatched ? `, last matched on ${lastMatched.valuationDate}` : ''}
        {matchedAgain ? `, matched again on ${matchedAgain.valuationDate}` : ''}
      </p>
      <p className="mt-1">{explanation}</p>
      {events.length > 0 && (
        <ul className="mt-1 space-y-0.5 tabular-nums">
          {!isExact && <li className={muted}>More than one choice of these fits:</li>}
          {events.map((event) => (
            <li key={event.id}>
              {(event.cashMoves?.at(-1)?.at ?? event.occurredAt).slice(0, 10)} {TYPE_LABELS[event.type]}{' '}
              {event.identifier ?? event.symbol ?? ''}{' '}
              {kind === 'cash' ? money(event.netAmount, event.currency) : `${number(event.quantity ?? 0)} units`}
            </li>
          ))}
        </ul>
      )}
    </li>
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
              <td className="py-2 pr-3">{balanceName(row)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.opening)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.change)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.closing)}</td>
              <td className="py-2 px-3 text-right whitespace-nowrap">{value(row, row.difference)}</td>
              <td
                className={`py-2 pl-3 whitespace-nowrap ${row.status === 'difference' && !row.timing ? 'text-red-600 dark:text-red-400' : ''}`}
              >
                {statusText(row)}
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

/** Each answer with what it changes, so nobody has to try one to find out */
function Answers({
  answers,
  busy,
  onAnswer,
}: { answers: Answer[]; busy: boolean; onAnswer: (answer: Answer) => void }) {
  if (answers.length === 0) return null
  return (
    <ul className="mt-3 space-y-2">
      {answers.map((answer) => (
        <li key={answer.label} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <button className={buttonClass} style={border} disabled={busy} onClick={() => onAnswer(answer)}>
            {answer.label}
          </button>
          <span className={muted}>{answer.effect}</span>
        </li>
      ))}
    </ul>
  )
}

function QuestionText({ question, currency }: { question: Question; currency: string }) {
  const { title, explanation, findings, missing } = question
  const isMissing = missing !== undefined && missing >= 0.01
  const cell = 'py-1.5 pr-4 align-top'
  return (
    <div className="text-sm mt-3">
      <p className="font-medium text-gray-900 dark:text-white">{title}</p>
      <p className="mt-1">{explanation}</p>
      {findings.length > 0 && (
        <div className="overflow-x-auto mt-2">
          <table className="w-full tabular-nums">
            <tbody>
              {findings.map(({ label, date, amount, currency, isEstimate, record }, i) => (
                <tr key={record?.record.id ?? i} className="border-b" style={border}>
                  <td className={`${cell} whitespace-nowrap`}>{label}</td>
                  <td className={`${cell} whitespace-nowrap ${muted}`}>{date}</td>
                  <td className={`${cell} w-full`}>{record && shortRecord(record)}</td>
                  <td className="py-1.5 text-right whitespace-nowrap">
                    {isEstimate && amount !== undefined ? 'should be about ' : ''}
                    {money(amount, currency)}
                  </td>
                </tr>
              ))}
              {missing !== undefined && Math.abs(missing) >= 0.01 && (
                <tr className="font-medium">
                  <td className={cell} colSpan={3}>
                    {isMissing ? 'Cash not found' : 'More cash than expected'}
                  </td>
                  <td className="py-1.5 text-right whitespace-nowrap">{money(Math.abs(missing), currency)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {isMissing && (
        <p className="mt-2">
          The rest may not be in Lokfi yet. If you have not run a Full Sync recently, run one in Brokerage Settings
          before you answer.
        </p>
      )}
    </div>
  )
}

function GroupCard({ item: { events, group }, all }: { item: Item; all: EffectiveEvent[] }) {
  const { act, busy, error } = useAction()
  const question = group && groupQuestionOf(group.kinds)
  const answers = question?.answers ?? []
  const kinds = group?.kinds ?? []
  const canSetType = kinds.includes('unclassified') && answers.length === 0 && !kinds.includes('possible_same_trade')
  // Without an answer for all, the events themselves are what to look at.
  const [limit, setLimit] = useState(question && answers.length === 0 && !canSetType ? GROUP_PAGE_SIZE : 0)
  const [type, setType] = useState<PortfolioEventType | ''>('')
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
      {question && (
        <div className="text-sm mt-3">
          <p className="font-medium text-gray-900 dark:text-white">{question.title}</p>
          <p className="mt-1">{question.explanation}</p>
        </div>
      )}
      <Answers answers={answers} busy={busy} onAnswer={({ decision }) => save(decision ? { decision } : {})} />
      <div className="flex flex-wrap items-center gap-2 mt-3">
        {canSetType && (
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
            <EventCard key={event.id} event={event} all={all} />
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
              <EventCard key={item.events[0].id} event={item.events[0]} all={events} />
            ) : (
              <GroupCard key={item.key} item={item} all={events} />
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

function EventCard({ event, all }: { event: EffectiveEvent; all: EffectiveEvent[] }) {
  const [editing, setEditing] = useState(false)
  const { act, busy, error } = useAction()
  const questions = questionsOf(event, all, (amount) => money(amount, event.currency))
  // Its cash is what the question is about.
  const isCashOpen = questions.some(({ kind }) => kind === 'possible_same_trade')
  const rawType = rawTypeOf(event)
  const repeats = event.records.flatMap((entry) => ('repeats' in entry && entry.repeats ? [entry.repeats] : []))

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
          {!isCashOpen && money(event.netAmount, event.currency)}
        </span>
      </div>
      <p className={`text-xs mt-1 ${muted}`}>
        {event.occurredAt.slice(0, 10)}, {SOURCE_NAMES[event.source] ?? event.source}
        {event.fees !== undefined && event.type !== 'FEE'
          ? `, including ${money(event.fees, event.currency)} fees`
          : ''}
      </p>

      {questions.map((question) => (
        <QuestionText key={question.kind} question={question} currency={event.currency} />
      ))}
      {!editing && (
        <Answers
          answers={questions[0]?.answers ?? []}
          busy={busy}
          onAnswer={({ decision }) => save(decision ? { decision } : {})}
        />
      )}

      <details className="mt-3 text-sm">
        <summary className={`cursor-pointer ${muted}`}>
          Broker records ({event.records.length + event.candidates.length})
        </summary>
        <ul className="mt-2 space-y-1">
          {[...event.records, ...event.candidates].map((entry) => (
            <li key={entry.record.id}>{describeRecord(entry)}</li>
          ))}
          {[...new Set(repeats.map(describeRepeats))].map((text) => (
            <li key={text}>{text}</li>
          ))}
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
          {button('Edit', () => setEditing(true))}
          {event.override && button('Undo', () => act(() => removeCorrections(db, [event.override!])))}
        </div>
      )}
      {error && <p className="text-sm mt-2 text-red-600 dark:text-red-400">{error}</p>}
    </li>
  )
}

/** What a record is about, for lines that already show its date and amount */
function shortRecord(entry: EventRecord): string {
  if (entry.recordTable === 'brokerageTransactions') {
    const { action, quantity, symbol, identifier, price, currency } = entry.record
    return `${action === 'BUY' ? 'Bought' : 'Sold'} ${number(quantity)} ${identifier ?? symbol} at ${number(price)} ${currency}`
  }
  const { rawType, action, symbol } = entry.record
  return [rawType, action, symbol].filter(Boolean).join(' ')
}

function describeRecord(entry: EventRecord): string {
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
