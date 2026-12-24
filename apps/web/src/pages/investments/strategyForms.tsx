import { type FormEvent, type ReactNode, useState } from 'react'
import { db } from '../../lib/db/db'
import type {
  AssetRef,
  CashHold,
  DbStrategy,
  DbStrategyOutsideBalance,
  StrategyPlace,
} from '../../lib/db/strategyRecords'
import type { EffectiveEvent } from '../../lib/investments/events/portfolioEvents'
import type { CashAllocation, HoldingAllocation } from '../../lib/investments/strategies/allocation'
import { type PlaceBalance, assetKey, placeKey } from '../../lib/investments/strategies/ledger'
import {
  StrategyError,
  assignEvent,
  leaveEventUnassigned,
  recordMove,
  recordSplit,
  saveOutsideBalance,
  saveStrategy,
  today,
} from '../../lib/investments/strategies/strategies'
import { type OpenEvent, eventCash } from '../../lib/investments/strategies/strategyEvents'
import { SOURCE_NAMES, TYPE_LABELS, border, buttonClass, inputClass, money, muted, number } from './investmentUi'

export const HOLD_LABELS: Record<CashHold, string> = {
  protected: 'protected',
  pending: 'pending',
  encumbered: 'collateral',
}
const HOLD_HINTS: Record<CashHold, string> = {
  protected: 'Protected: not to be spent',
  pending: 'Pending: for an open order or payment',
  encumbered: 'Collateral: backs an option or a loan',
}

export function placeName(place: StrategyPlace | undefined, strategies: DbStrategy[]): string {
  if (!place) return 'Unassigned'
  const name = strategies.find(({ id }) => id === place.strategyId)?.name ?? 'Unknown strategy'
  const holds = (place.holds ?? []).map((hold) => HOLD_LABELS[hold])
  return holds.length > 0 ? `${name} (${holds.join(', ')})` : name
}

/** Runs one change at a time and shows why it was refused */
export function useAction(onDone?: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  async function run(change: () => Promise<unknown>) {
    setBusy(true)
    setError(undefined)
    try {
      await change()
      onDone?.()
    } catch (reason) {
      if (!(reason instanceof StrategyError)) console.error('[strategies]', reason)
      setError(reason instanceof StrategyError ? reason.message : 'This could not be saved. Please try again.')
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

export const ErrorText = ({ children }: { children?: ReactNode }) =>
  children ? (
    <p role="alert" className="text-sm mt-2 text-red-600 dark:text-red-400">
      {children}
    </p>
  ) : null

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="text-xs space-y-1 block">
      <span>{label}</span>
      {children}
    </label>
  )
}

function Form({
  action,
  submit = 'Save',
  onCancel,
  children,
  onSubmit,
}: {
  action: ReturnType<typeof useAction>
  submit?: string
  onCancel: () => void
  children: ReactNode
  onSubmit: () => Promise<unknown>
}) {
  function handle(e: FormEvent) {
    e.preventDefault()
    action.run(onSubmit)
  }
  return (
    <form onSubmit={handle} className="mt-3 p-4 rounded-xl border" style={border}>
      <div className="grid gap-3 sm:grid-cols-2">{children}</div>
      <ErrorText>{action.error}</ErrorText>
      <div className="flex gap-2 mt-3">
        <button type="submit" className={buttonClass} style={border} disabled={action.busy}>
          {submit}
        </button>
        <button type="button" className={buttonClass} style={border} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** Text to number; anything unreadable is refused when saving */
const toNumber = (text: string) => (text.trim() === '' ? Number.NaN : Number(text.replace(/,/g, '')))

export function StrategyForm({ strategy, onDone }: { strategy?: DbStrategy; onDone: () => void }) {
  const action = useAction(onDone)
  const [name, setName] = useState(strategy?.name ?? '')
  const [note, setNote] = useState(strategy?.note ?? '')
  return (
    <Form action={action} onCancel={onDone} onSubmit={() => saveStrategy(db, { id: strategy?.id, name, note })}>
      <Field label="Name">
        <input className={inputClass} style={border} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Note (optional)">
        <input className={inputClass} style={border} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Form>
  )
}

/** Assign units or cash, take them back, or pass them on to another strategy */
export function MoveForm({
  asset,
  balances,
  unassigned,
  currency,
  strategies,
  canUseAmount,
  onDone,
}: {
  asset: AssetRef
  /** What strategies hold of it now */
  balances: PlaceBalance[]
  unassigned?: number
  currency: string
  strategies: DbStrategy[]
  canUseAmount: boolean
  onDone: () => void
}) {
  const action = useAction(onDone)
  const isCash = asset.kind === 'cash'
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [measure, setMeasure] = useState<'units' | 'amount'>(isCash ? 'amount' : 'units')
  const [quantity, setQuantity] = useState('')
  const [date, setDate] = useState(today)
  const [note, setNote] = useState('')
  const [holds, setHolds] = useState<CashHold[]>([])
  const [heldByBroker, setHeldByBroker] = useState(false)

  const balanceKey = (balance: PlaceBalance) => `${balance.measure}|${placeKey(balance.place)}`
  const source = balances.find((balance) => balanceKey(balance) === from)
  const usedMeasure = source?.measure ?? measure
  const show = (value: number, kind: 'units' | 'amount') =>
    kind === 'units' ? `${number(value)} units` : money(value, currency)
  const canBeLocked = holds.includes('pending') || holds.includes('encumbered')

  function save() {
    const target: StrategyPlace | undefined = to
      ? {
          strategyId: to,
          ...(isCash && holds.length > 0 ? { holds } : {}),
          ...(isCash && canBeLocked && heldByBroker ? { heldByBroker } : {}),
        }
      : undefined
    return recordMove(db, {
      asset,
      measure: usedMeasure,
      quantity: toNumber(quantity),
      from: source?.place,
      to: target,
      date,
      note,
    })
  }

  return (
    <Form action={action} onCancel={onDone} onSubmit={save}>
      <Field label="From">
        <select className={inputClass} style={border} value={from} onChange={(e) => setFrom(e.target.value)}>
          <option value="">
            Unassigned{unassigned === undefined ? '' : `: ${show(unassigned, isCash ? 'amount' : 'units')}`}
          </option>
          {balances.map((balance) => (
            <option key={balanceKey(balance)} value={balanceKey(balance)}>
              {placeName(balance.place, strategies)}: {show(balance.quantity, balance.measure)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="To">
        <select className={inputClass} style={border} value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Unassigned</option>
          {strategies
            .filter(({ closedOn }) => !closedOn)
            .map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
        </select>
      </Field>
      {!isCash && canUseAmount && !source && (
        <Field label="Assign as">
          <select
            className={inputClass}
            style={border}
            value={measure}
            onChange={(e) => setMeasure(e.target.value as 'units' | 'amount')}
          >
            <option value="units">Number of units</option>
            <option value="amount">Fixed amount in {currency}</option>
          </select>
        </Field>
      )}
      <Field label={usedMeasure === 'units' ? 'Units' : `Amount in ${currency}`}>
        <input
          className={inputClass}
          style={border}
          inputMode="decimal"
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)}
        />
      </Field>
      <Field label="Counts from (New York date)">
        <input
          type="date"
          className={inputClass}
          style={border}
          value={date}
          max={today()}
          onChange={(e) => setDate(e.target.value)}
        />
      </Field>
      <Field label="Note (optional)">
        <input className={inputClass} style={border} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {isCash && to && (
        <fieldset className="text-sm space-y-1 sm:col-span-2">
          <legend className="text-xs mb-1">Why it cannot be spent (optional, more than one is possible)</legend>
          {(Object.keys(HOLD_HINTS) as CashHold[]).map((hold) => (
            <label key={hold} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={holds.includes(hold)}
                onChange={(e) => setHolds(e.target.checked ? [...holds, hold] : holds.filter((h) => h !== hold))}
              />
              {HOLD_HINTS[hold]}
            </label>
          ))}
          {canBeLocked && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={heldByBroker} onChange={(e) => setHeldByBroker(e.target.checked)} />
              My broker already locks this cash, so do not subtract it twice
            </label>
          )}
        </fieldset>
      )}
    </Form>
  )
}

export function SplitForm({ asset, event, onDone }: { asset: AssetRef; event?: EffectiveEvent; onDone: () => void }) {
  const action = useAction(onDone)
  const [newUnits, setNewUnits] = useState('')
  const [oldUnits, setOldUnits] = useState('1')
  const [date, setDate] = useState(event?.occurredAt.slice(0, 10) ?? today())
  const save = () => recordSplit(db, { asset, newUnits: toNumber(newUnits), oldUnits: toNumber(oldUnits), date }, event)
  return (
    <Form action={action} submit="Record split" onCancel={onDone} onSubmit={save}>
      <Field label="New units">
        <input
          className={inputClass}
          style={border}
          inputMode="decimal"
          placeholder="2"
          value={newUnits}
          onChange={(e) => setNewUnits(e.target.value)}
        />
      </Field>
      <Field label="For this many old units">
        <input
          className={inputClass}
          style={border}
          inputMode="decimal"
          value={oldUnits}
          onChange={(e) => setOldUnits(e.target.value)}
        />
      </Field>
      <Field label="First day with the new units (New York date)">
        <input
          type="date"
          className={inputClass}
          style={border}
          value={date}
          max={today()}
          onChange={(e) => setDate(e.target.value)}
        />
      </Field>
    </Form>
  )
}

export function OutsideForm({
  current,
  strategies,
  onDone,
}: {
  current?: DbStrategyOutsideBalance
  strategies: DbStrategy[]
  onDone: () => void
}) {
  const action = useAction(onDone)
  const [strategyId, setStrategyId] = useState(current?.strategyId ?? '')
  const [name, setName] = useState(current?.name ?? '')
  const [currency, setCurrency] = useState(current?.currency ?? 'SGD')
  const [amount, setAmount] = useState(current?.amount.toString() ?? '')
  const [asOf, setAsOf] = useState(today)
  async function save() {
    if (!strategyId) throw new StrategyError('Choose a strategy.')
    await saveOutsideBalance(db, {
      accountId: current?.accountId,
      strategyId,
      name,
      currency,
      amount: toNumber(amount),
      asOf,
    })
  }
  return (
    <Form action={action} onCancel={onDone} onSubmit={save}>
      <Field label="Account name">
        <input className={inputClass} style={border} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <StrategySelect label="Strategy" strategies={strategies} value={strategyId} onChange={setStrategyId} />
      <Field label="Currency">
        <input
          className={inputClass}
          style={border}
          value={currency}
          disabled={!!current}
          onChange={(e) => setCurrency(e.target.value)}
        />
      </Field>
      <Field label="Balance">
        <input
          className={inputClass}
          style={border}
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </Field>
      <Field label="As of">
        <input
          type="date"
          className={inputClass}
          style={border}
          value={asOf}
          max={today()}
          onChange={(e) => setAsOf(e.target.value)}
        />
      </Field>
    </Form>
  )
}

function StrategySelect({
  label,
  strategies,
  value,
  onChange,
}: {
  label: string
  strategies: DbStrategy[]
  value: string
  onChange: (id: string) => void
}) {
  return (
    <Field label={label}>
      <select className={inputClass} style={border} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose</option>
        {strategies
          .filter(({ closedOn }) => !closedOn)
          .map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
      </select>
    </Field>
  )
}

const SAME = 'same'

export function OpenEventCard({
  item: { event, unitsLeft, cashLeft, started },
  strategies,
  balances,
  segmented,
}: {
  item: OpenEvent
  strategies: DbStrategy[]
  balances: PlaceBalance[]
  segmented: ReadonlySet<string>
}) {
  const [mode, setMode] = useState<'assign' | 'split'>()
  const action = useAction()
  const text = [
    unitsLeft ? `${number(unitsLeft)} units` : '',
    event.netAmount === undefined ? 'amount unknown' : cashLeft ? money(cashLeft, event.currency) : '',
  ].filter(Boolean)
  return (
    <li
      className="p-4 rounded-xl border"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="font-medium text-gray-900 dark:text-white">
          {TYPE_LABELS[event.type]} {event.identifier ?? event.symbol ?? ''}
        </span>
        <span className="tabular-nums text-sm">
          {started ? 'Left to assign: ' : ''}
          {text.join(', ')}
        </span>
      </div>
      <p className={`text-xs mt-1 ${muted}`}>
        {event.occurredAt.slice(0, 10)}, {SOURCE_NAMES[event.source] ?? event.source}
        {event.review ? '. The Review tab has an open question about this one.' : ''}
      </p>
      {mode === 'assign' && (
        <AssignForm
          item={{ event, unitsLeft, cashLeft, started }}
          strategies={strategies}
          balances={balances.filter(({ asset }) => assetKey(asset) === assetKey(eventCash(event, segmented)))}
          onDone={() => setMode(undefined)}
        />
      )}
      {mode === 'split' && event.securityKey && (
        <SplitForm
          asset={{ kind: 'holding', source: event.source, securityKey: event.securityKey }}
          event={event}
          onDone={() => setMode(undefined)}
        />
      )}
      {!mode && (
        <div className="flex flex-wrap gap-2 mt-3">
          <button className={buttonClass} style={border} onClick={() => setMode('assign')}>
            Assign to a strategy
          </button>
          {event.type === 'CORPORATE_ACTION' && event.securityKey && (
            <button className={buttonClass} style={border} onClick={() => setMode('split')}>
              It is a share split
            </button>
          )}
          <button
            className={buttonClass}
            style={border}
            disabled={action.busy}
            onClick={() => action.run(() => leaveEventUnassigned(db, event))}
          >
            Not for a strategy
          </button>
        </div>
      )}
      <ErrorText>{action.error}</ErrorText>
    </li>
  )
}

function AssignForm({
  item: { event, unitsLeft = 0, cashLeft = 0 },
  strategies,
  balances,
  onDone,
}: {
  item: OpenEvent
  strategies: DbStrategy[]
  /** Cash that strategies hold where this event was booked */
  balances: PlaceBalance[]
  onDone: () => void
}) {
  const action = useAction(onDone)
  const [strategyId, setStrategyId] = useState('')
  const [units, setUnits] = useState(String(Math.abs(unitsLeft)))
  // Income and proceeds stay where they arose unless the user says otherwise
  const [cash, setCash] = useState(cashLeft > 0 ? SAME : '')
  const open = strategies.filter(({ closedOn }) => !closedOn)

  async function save() {
    if (!strategyId) throw new StrategyError('Choose a strategy.')
    const place =
      cash === SAME
        ? { strategyId }
        : cashLeft > 0
          ? cash && { strategyId: cash }
          : balances.find((balance) => placeKey(balance.place) === cash)?.place
    await assignEvent(db, event, {
      strategyId,
      units: unitsLeft === 0 ? undefined : toNumber(units),
      cash: place || null,
    })
  }

  return (
    <Form action={action} onCancel={onDone} onSubmit={save}>
      <StrategySelect label="Strategy" strategies={strategies} value={strategyId} onChange={setStrategyId} />
      {unitsLeft !== 0 && (
        <Field label={`Units, up to ${number(Math.abs(unitsLeft))}`}>
          <input
            className={inputClass}
            style={border}
            inputMode="decimal"
            value={units}
            onChange={(e) => setUnits(e.target.value)}
          />
        </Field>
      )}
      {cashLeft > 0 && (
        <Field label="The money">
          <select className={inputClass} style={border} value={cash} onChange={(e) => setCash(e.target.value)}>
            <option value={SAME}>Stays in this strategy</option>
            <option value="">Goes to unassigned cash</option>
            {open
              .filter(({ id }) => id !== strategyId)
              .map(({ id, name }) => (
                <option key={id} value={id}>
                  Goes to {name}
                </option>
              ))}
          </select>
        </Field>
      )}
      {cashLeft < 0 && (
        <Field label="Paid from">
          <select className={inputClass} style={border} value={cash} onChange={(e) => setCash(e.target.value)}>
            <option value="">Unassigned cash</option>
            {balances.map(({ place, quantity }) => (
              <option key={placeKey(place)} value={placeKey(place)}>
                {placeName(place, strategies)}: {money(quantity, event.currency)}
              </option>
            ))}
          </select>
        </Field>
      )}
    </Form>
  )
}

/** The part of an allocation row the move form needs */
export const moveProps = (row: HoldingAllocation | CashAllocation, balances: PlaceBalance[]) => ({
  asset: row.asset,
  currency: row.currency,
  balances: balances.filter(({ asset }) => assetKey(asset) === assetKey(row.asset)),
  unassigned: 'unassignedUnits' in row ? row.unassignedUnits : row.unassigned,
  canUseAmount: 'unassignedUnits' in row && (row.value ?? 0) > 0,
})
