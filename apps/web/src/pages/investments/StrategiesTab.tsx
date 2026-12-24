import { Fragment, type ReactNode, useMemo, useState } from 'react'
import { db } from '../../lib/db/db'
import type { DbStrategy, DbStrategyEntry } from '../../lib/db/strategyRecords'
import { tryConvertAmount } from '../../lib/fx/convert'
import type {
  AllocationState,
  CashAllocation,
  HoldingAllocation,
  StrategyValue,
} from '../../lib/investments/strategies/allocation'
import { type PlaceBalance, assetKey, compareEntries, replayEntries } from '../../lib/investments/strategies/ledger'
import {
  closeStrategy,
  describeAsset,
  outsideBalancesAt,
  removeOutsideAccount,
  reopenStrategy,
  today,
  undoEntries,
} from '../../lib/investments/strategies/strategies'
import {
  type OpenEvent,
  type StrategyIncome,
  entriesByEvent,
  remainingOf,
  segmentedSources,
  strategyIncome,
} from '../../lib/investments/strategies/strategyEvents'
import { addDays } from '../../lib/investments/tradingCalendar'
import type { CurrencyOption } from './currencyPreference'
import { SOURCE_NAMES, TYPE_LABELS, border, buttonClass, money, muted, number } from './investmentUi'
import {
  ErrorText,
  MoveForm,
  OpenEventCard,
  OutsideForm,
  SplitForm,
  StrategyForm,
  moveProps,
  placeName,
  useAction,
} from './strategyForms'
import type { StrategyOverview } from './useStrategies'

const RECENT_DAYS = 90
const PAGE_SIZE = 20

interface StrategiesTabProps {
  overview: StrategyOverview | undefined
  preferredCurrency: CurrencyOption
  fxRates: Record<string, number> | null
}

export function StrategiesTab({ overview, preferredCurrency, fxRates }: StrategiesTabProps) {
  const [creating, setCreating] = useState(false)
  const balances = useMemo(() => replayEntries(overview?.entries ?? []).balances, [overview?.entries])
  if (!overview) return null
  const { strategies } = overview

  const create = creating ? (
    <StrategyForm onDone={() => setCreating(false)} />
  ) : (
    <button className={buttonClass} style={border} onClick={() => setCreating(true)}>
      New strategy
    </button>
  )
  if (strategies.length === 0) {
    return (
      <Section
        title="Strategies"
        text="A strategy is a purpose for part of your portfolio, such as an emergency reserve or money for taxes. You create it and decide which units and cash belong to it. Lokfi never guesses. Your buckets and your portfolio total stay as they are."
      >
        {create}
      </Section>
    )
  }
  return (
    <div className="space-y-8">
      <ValueSection overview={overview} currency={preferredCurrency} fxRates={fxRates}>
        {create}
      </ValueSection>
      <OpenSection overview={overview} balances={balances} />
      <HoldingSection rows={overview.allocation.holdings} strategies={strategies} balances={balances} />
      <CashSection rows={overview.allocation.cash} strategies={strategies} balances={balances} />
      <OutsideSection overview={overview} />
      <HistorySection entries={overview.entries} strategies={strategies} />
    </div>
  )
}

function Section({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="text-base font-semibold text-gray-900 dark:text-white mb-1">{title}</h2>
      {text && <p className={`text-sm mb-3 ${muted}`}>{text}</p>}
      {children}
    </section>
  )
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className={`border-b text-xs ${muted}`} style={border}>
            {head.map((label, i) => (
              <th key={label} className={`py-2 px-2 ${i === 0 ? 'text-left' : 'text-right'}`}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

const cell = 'py-2 px-2 text-right whitespace-nowrap tabular-nums'

// ── Values ──────────────────────────────────────────────────────────────────

interface Sums {
  positions: string
  cash: string
  total: string
}

/** Sums in the chosen currency, or for each currency when "Original" is chosen */
function sumsOf(
  { subtotals, complete }: Omit<StrategyValue, 'strategyId'>,
  currency: CurrencyOption,
  fxRates: Record<string, number> | null
): Sums {
  const show = (pick: (row: StrategyValue['subtotals'][number]) => number) => {
    if (currency === 'Original') {
      const amounts = subtotals.filter((row) => pick(row) !== 0).map((row) => money(pick(row), row.currency))
      return amounts.join(' + ') || '0.00'
    }
    const converted = subtotals.map((row) => tryConvertAmount(pick(row), row.currency, currency, fxRates))
    if (converted.includes(null)) return 'No exchange rate'
    return money(
      converted.reduce<number>((sum, value) => sum + (value ?? 0), 0),
      currency
    )
  }
  return {
    positions: show((row) => row.positions),
    cash: show((row) => row.cash),
    total: show((row) => row.positions + row.cash) + (complete ? '' : ' *'),
  }
}

function ValueSection({
  overview: { strategies, allocation, entries },
  currency,
  fxRates,
  children,
}: {
  overview: StrategyOverview
  currency: CurrencyOption
  fxRates: Record<string, number> | null
  children: ReactNode
}) {
  const { values } = allocation
  const income = strategyIncome(entries)
  const byCurrency = new Map<string, StrategyValue['subtotals'][number]>()
  for (const { currency: code, positions, cash } of values.flatMap(({ subtotals }) => subtotals)) {
    const sum = byCurrency.get(code) ?? { currency: code, positions: 0, cash: 0 }
    byCurrency.set(code, { currency: code, positions: sum.positions + positions, cash: sum.cash + cash })
  }
  const complete = values.every((value) => value.complete)
  const rest = values.find(({ strategyId }) => strategyId === null) ?? { subtotals: [], complete: true }
  const total = sumsOf({ subtotals: [...byCurrency.values()], complete }, currency, fxRates)
  const closed = strategies.filter(({ closedOn }) => closedOn)

  return (
    <Section
      title="Strategies"
      text="What each strategy is worth now. Assigning and transferring only changes how the total is divided, never the total."
    >
      <Table head={['Strategy', 'Holdings', 'Cash', 'Total', '']}>
        {strategies
          .filter(({ closedOn }) => !closedOn)
          .map((strategy) => (
            <StrategyRow
              key={strategy.id}
              strategy={strategy}
              sums={sumsOf(
                values.find(({ strategyId }) => strategyId === strategy.id) ?? { subtotals: [], complete: true },
                currency,
                fxRates
              )}
              income={income.filter(({ strategyId }) => strategyId === strategy.id)}
            />
          ))}
        <SumRow label="Unassigned" sums={sumsOf(rest, currency, fxRates)} />
        <SumRow label="Whole portfolio" sums={total} strong />
      </Table>
      {!complete && (
        <p className={`text-xs mt-2 ${muted}`}>* Leaves out holdings or cash without a known price or balance.</p>
      )}
      <div className="mt-3">{children}</div>
      {closed.length > 0 && (
        <details className="mt-3 text-sm">
          <summary className={`cursor-pointer ${muted}`}>Closed strategies ({closed.length})</summary>
          <ul className="mt-2 space-y-2">
            {closed.map(({ id, name, closedOn }) => (
              <li key={id} className="flex items-center gap-3">
                {name}, closed on {closedOn}
                <button className={buttonClass} style={border} onClick={() => reopenStrategy(db, id)}>
                  Reopen
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Section>
  )
}

function SumRow({ label, sums, strong }: { label: string; sums: Sums; strong?: boolean }) {
  return (
    <tr className={`border-b ${strong ? 'font-semibold text-gray-900 dark:text-white' : ''}`} style={border}>
      <td className="py-2 px-2">{label}</td>
      <td className={cell}>{sums.positions}</td>
      <td className={cell}>{sums.cash}</td>
      <td className={cell}>{sums.total}</td>
      <td />
    </tr>
  )
}

function StrategyRow({ strategy, sums, income }: { strategy: DbStrategy; sums: Sums; income: StrategyIncome[] }) {
  const [editing, setEditing] = useState(false)
  const action = useAction()
  function close() {
    if (window.confirm(`Close ${strategy.name}? Its holdings and cash become unassigned. Its history is kept.`)) {
      action.run(() => closeStrategy(db, strategy.id))
    }
  }
  return (
    <>
      <tr className="border-b" style={border}>
        <td className="py-2 px-2">
          <span className="text-gray-900 dark:text-white">{strategy.name}</span>
          {strategy.note && <p className={`text-xs ${muted}`}>{strategy.note}</p>}
          {income.map(({ currency, retained, paidOut }) => (
            <p key={currency} className={`text-xs ${muted}`}>
              Dividends and interest: {money(retained, currency)} kept, {money(paidOut, currency)} paid out
            </p>
          ))}
          <ErrorText>{action.error}</ErrorText>
        </td>
        <td className={cell}>{sums.positions}</td>
        <td className={cell}>{sums.cash}</td>
        <td className={cell}>{sums.total}</td>
        <td className={`${cell} space-x-2`}>
          <button className={buttonClass} style={border} onClick={() => setEditing(!editing)}>
            Edit
          </button>
          <button className={buttonClass} style={border} disabled={action.busy} onClick={close}>
            Close
          </button>
        </td>
      </tr>
      {editing && (
        <tr>
          <td colSpan={5}>
            <StrategyForm strategy={strategy} onDone={() => setEditing(false)} />
          </td>
        </tr>
      )}
    </>
  )
}

// ── Events to assign ────────────────────────────────────────────────────────

function OpenSection({ overview, balances }: { overview: StrategyOverview; balances: PlaceBalance[] }) {
  const { open, events, entries, strategies, allocation } = overview
  const [showRecent, setShowRecent] = useState(false)
  const [limit, setLimit] = useState(PAGE_SIZE)
  const recent = useMemo((): OpenEvent[] => {
    const listed = new Set(open.map(({ event }) => event.id))
    const byEvent = entriesByEvent(events, entries)
    const since = addDays(today(), -RECENT_DAYS)
    return events
      .filter((event) => event.occurredAt >= since && !listed.has(event.id) && !byEvent.has(event.id))
      .map((event) => ({ event, ...remainingOf(event, []) }))
  }, [open, events, entries])
  const shown = showRecent ? [...open, ...recent] : open
  const segmented = segmentedSources(allocation.cash.map(({ asset }) => asset))

  return (
    <Section
      title={`Trades and payments to assign (${open.length})`}
      text="These happened after you assigned the holding to a strategy. Your broker does not know which strategy they were for, so you decide."
    >
      {open.length === 0 && <p className="text-sm">Nothing to assign.</p>}
      <ul className="space-y-3 mt-3">
        {shown.slice(0, limit).map((item) => (
          <OpenEventCard
            key={item.event.id}
            item={item}
            strategies={strategies}
            balances={balances}
            segmented={segmented}
          />
        ))}
      </ul>
      <div className="flex flex-wrap gap-2 mt-3">
        {shown.length > limit && (
          <button className={buttonClass} style={border} onClick={() => setLimit(limit + PAGE_SIZE)}>
            Show more
          </button>
        )}
        {recent.length > 0 && (
          <button className={buttonClass} style={border} onClick={() => setShowRecent(!showRecent)}>
            {showRecent ? 'Hide other events' : `Show other events of the last ${RECENT_DAYS} days (${recent.length})`}
          </button>
        )}
      </div>
    </Section>
  )
}

// ── Holdings and cash ───────────────────────────────────────────────────────

const PROBLEMS: Partial<Record<AllocationState, string>> = {
  too_many_units:
    'More units are assigned than you hold. If you sold some, assign the sale above. Otherwise move the extra units back to Unassigned.',
  too_much_money: 'More is assigned than this is worth now. Move the difference back to Unassigned.',
  unknown: 'Your broker gave no price or balance, so this cannot be checked.',
  account_changed:
    'Your broker now reports this cash under another account. Move it back to Unassigned here, then assign it again from the account it is in now.',
  unclear:
    'Strategy cash in this currency is still assigned to an account your broker no longer reports, see below. Until you move it, Lokfi cannot say what is available.',
}

type RowProps<T> = { row: T; strategies: DbStrategy[]; balances: PlaceBalance[] }

function HoldingSection({ rows, ...rest }: { rows: HoldingAllocation[] } & Omit<RowProps<never>, 'row'>) {
  return (
    <Section title="Holdings" text="Split a holding over several strategies by units or by a fixed amount.">
      <Table head={['Holding', 'Held', 'Strategies', 'Unassigned', '']}>
        {rows.map((row) => (
          <HoldingRow key={assetKey(row.asset)} row={row} {...rest} />
        ))}
      </Table>
    </Section>
  )
}

function HoldingRow({ row, strategies, balances }: RowProps<HoldingAllocation>) {
  const [form, setForm] = useState<'move' | 'split'>()
  const name = describeAsset(row.asset)
  const hasUnits = row.parts.some(({ units }) => units !== 0)
  return (
    <Fragment>
      <tr className={form || PROBLEMS[row.state] ? '' : 'border-b'} style={border}>
        <td className="py-2 px-2">
          {name} <span className={`text-xs ${muted}`}>{SOURCE_NAMES[row.asset.source] ?? row.asset.source}</span>
        </td>
        <td className={cell}>
          {number(row.quantity)}
          <p className={`text-xs ${muted}`}>{money(row.value, row.currency)}</p>
        </td>
        <td className={cell}>
          {row.parts.map(({ strategyId, units, amount }) => (
            <p key={strategyId}>
              {placeName({ strategyId }, strategies)}:{' '}
              {[units !== 0 && number(units), amount !== 0 && money(amount, row.currency)].filter(Boolean).join(' + ')}
            </p>
          ))}
        </td>
        <td className={cell}>
          {number(row.unassignedUnits)}
          <p className={`text-xs ${muted}`}>{money(row.unassignedValue, row.currency)}</p>
        </td>
        <td className={`${cell} space-x-2`}>
          <button
            className={buttonClass}
            style={border}
            aria-label={`Move ${name}`}
            onClick={() => setForm(form === 'move' ? undefined : 'move')}
          >
            Move
          </button>
          {hasUnits && (
            <button
              className={buttonClass}
              style={border}
              aria-label={`Share split of ${name}`}
              onClick={() => setForm(form === 'split' ? undefined : 'split')}
            >
              Share split
            </button>
          )}
        </td>
      </tr>
      <Below state={row.state}>
        {form === 'move' && (
          <MoveForm {...moveProps(row, balances)} strategies={strategies} onDone={() => setForm(undefined)} />
        )}
        {form === 'split' && <SplitForm asset={row.asset} onDone={() => setForm(undefined)} />}
      </Below>
    </Fragment>
  )
}

function Below({ state, children }: { state: AllocationState; children: ReactNode[] | ReactNode }) {
  const hasForm = Array.isArray(children) ? children.some(Boolean) : !!children
  if (!hasForm && !PROBLEMS[state]) return null
  return (
    <tr className="border-b" style={border}>
      <td colSpan={9} className="px-2 pb-3">
        {PROBLEMS[state] && <p className="text-sm text-red-600 dark:text-red-400">{PROBLEMS[state]}</p>}
        {children}
      </td>
    </tr>
  )
}

function CashSection({ rows, ...rest }: { rows: CashAllocation[] } & Omit<RowProps<never>, 'row'>) {
  return (
    <Section
      title="Cash"
      text="Cash in a strategy is set aside. Available is what is left after everything that is set aside or locked by your broker. Cash with several reasons is subtracted once."
    >
      <Table
        head={[
          'Account',
          'Balance',
          'Earmarked',
          'Protected',
          'Pending',
          'Collateral',
          'Other broker locks',
          'Available',
          '',
        ]}
      >
        {rows.map((row) => (
          <CashRow key={assetKey(row.asset)} row={row} {...rest} />
        ))}
      </Table>
    </Section>
  )
}

function CashRow({ row, strategies, balances }: RowProps<CashAllocation>) {
  const [moving, setMoving] = useState(false)
  const { asset, currency } = row
  const segment = asset.kind === 'cash' && asset.segType ? ` (${asset.segType})` : ''
  const label = `${SOURCE_NAMES[asset.source] ?? asset.source} ${currency}${segment}`
  return (
    <Fragment>
      <tr className={moving || PROBLEMS[row.state] ? '' : 'border-b'} style={border}>
        <td className="py-2 px-2">
          {label}
          {row.parts.map(({ place, amount }, i) => (
            <p key={i} className={`text-xs ${muted}`}>
              {placeName(place, strategies)}: {money(amount, currency)}
            </p>
          ))}
        </td>
        {[
          row.balance,
          row.earmarked,
          row.protected,
          row.pending,
          row.encumbered,
          row.otherBrokerHeld,
          row.available,
        ].map((amount, i) => (
          <td key={i} className={cell}>
            {amount === undefined
              ? 'Unknown'
              : amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </td>
        ))}
        <td className={cell}>
          <button
            className={buttonClass}
            style={border}
            aria-label={`Move ${label} cash`}
            onClick={() => setMoving(!moving)}
          >
            Move
          </button>
        </td>
      </tr>
      <Below state={row.state}>
        {moving && <MoveForm {...moveProps(row, balances)} strategies={strategies} onDone={() => setMoving(false)} />}
      </Below>
    </Fragment>
  )
}

// ── Money outside Lokfi ─────────────────────────────────────────────────────

function OutsideSection({ overview: { outside, strategies } }: { overview: StrategyOverview }) {
  const [editing, setEditing] = useState<string>()
  const done = () => setEditing(undefined)
  const rows = outsideBalancesAt(outside, today())
  return (
    <Section
      title="Money outside Lokfi"
      text="Balances you enter yourself, such as a savings account that belongs to a reserve. Lokfi cannot check them, so they are never part of the portfolio total or of available cash."
    >
      <ul className="space-y-2 text-sm">
        {rows.map((row) => (
          <li key={row.accountId}>
            <div className="flex flex-wrap items-center gap-3">
              <span>
                {row.name}: {money(row.amount, row.currency)}
              </span>
              <span className={muted}>
                {placeName({ strategyId: row.strategyId }, strategies)}, as of {row.asOf}
              </span>
              <button className={buttonClass} style={border} onClick={() => setEditing(row.accountId)}>
                Update
              </button>
              <button className={buttonClass} style={border} onClick={() => removeOutsideAccount(db, row.accountId)}>
                Remove
              </button>
            </div>
            {editing === row.accountId && <OutsideForm current={row} strategies={strategies} onDone={done} />}
          </li>
        ))}
      </ul>
      {editing === 'new' ? (
        <OutsideForm strategies={strategies} onDone={done} />
      ) : (
        <button className={`mt-3 ${buttonClass}`} style={border} onClick={() => setEditing('new')}>
          Add an outside balance
        </button>
      )}
    </Section>
  )
}

// ── History ─────────────────────────────────────────────────────────────────

function HistorySection({ entries, strategies }: { entries: DbStrategyEntry[]; strategies: DbStrategy[] }) {
  const [limit, setLimit] = useState(PAGE_SIZE)
  const groups = new Map<string, DbStrategyEntry[]>()
  for (const entry of entries
    .filter(({ deletedAt }) => !deletedAt)
    .sort(compareEntries)
    .reverse()) {
    groups.set(entry.groupId, [entry, ...(groups.get(entry.groupId) ?? [])])
  }
  if (groups.size === 0) return null
  return (
    <Section
      title="History"
      text="Every change you made, by the date it counts from. Undo corrects a mistake, also for past dates."
    >
      <ul className="space-y-2">
        {[...groups].slice(0, limit).map(([id, group]) => (
          <HistoryRow key={id} id={id} group={group} strategies={strategies} />
        ))}
      </ul>
      {groups.size > limit && (
        <button className={`mt-3 ${buttonClass}`} style={border} onClick={() => setLimit(limit + PAGE_SIZE)}>
          Show more
        </button>
      )}
    </Section>
  )
}

function HistoryRow({ id, group, strategies }: { id: string; group: DbStrategyEntry[]; strategies: DbStrategy[] }) {
  const action = useAction()
  const note = group.find((entry) => entry.note)?.note
  return (
    <li className="flex items-start justify-between gap-3 text-sm border-b pb-2" style={border}>
      <div>
        <span className={muted}>{group[0].date}</span>
        {group.map((entry) => (
          <p key={entry.id}>{describeEntry(entry, strategies)}</p>
        ))}
        {note && <p className={`text-xs ${muted}`}>{note}</p>}
        <ErrorText>{action.error}</ErrorText>
      </div>
      <button
        className={buttonClass}
        style={border}
        disabled={action.busy}
        onClick={() => action.run(() => undoEntries(db, id))}
      >
        Undo
      </button>
    </li>
  )
}

function describeEntry(entry: DbStrategyEntry, strategies: DbStrategy[]): string {
  const { kind, asset, measure, quantity, currency = '', from, to, event, ratio = 1 } = entry
  const name = describeAsset(asset)
  if (kind === 'split') return `Share split of ${name}: units multiplied by ${number(ratio)}`
  const size = (value: number) =>
    measure === 'units'
      ? `${number(value)} ${name}`
      : `${money(value, currency)}${asset.kind === 'cash' ? '' : ` of ${name}`}`
  if (kind === 'move') return `${size(quantity)}: ${placeName(from, strategies)} to ${placeName(to, strategies)}`
  const type = event ? TYPE_LABELS[event.type] : 'Event'
  if (!to) return `${type} of ${name}: not for a strategy`
  return `${type}, ${placeName(to, strategies)}: ${quantity > 0 ? '+' : ''}${size(quantity)}`
}
