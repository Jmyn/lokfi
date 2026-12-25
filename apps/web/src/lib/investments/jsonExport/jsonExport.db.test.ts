import 'fake-indexeddb/auto'
import Ajv2020 from 'ajv/dist/2020'
import type { Table } from 'dexie'
import { beforeEach, describe, expect, it } from 'vitest'
import { EXPORTED_AT, PUT, UNCOVERED_CALL, loadExportFixture } from '../../../test/exportFixture'
import { loadSyntheticProfile } from '../../../test/syntheticProfile'
import { adaptFundDetail } from '../../brokerage/tiger/tiger-adapter'
import { buildBackupPayload, importBackupPayload, normalizeBackupForImport } from '../../db/backup'
import { db } from '../../db/db'
import { loadPortfolioEvents, refreshPortfolioEvents, saveCorrection } from '../events/portfolioEvents'
import type { CurrentExport, HistoryExport } from './buildJsonExport'
import { contentHash } from './codes'
import { CURRENT_GUIDE } from './guide'
import { createHistoryExport, createJsonExport } from './index'
import schema from './portfolio-export-v2.schema.json'
import { allEvents, emptyStore, isMatchingPair, readAll, readExport } from './sampleReader'

async function current(at = EXPORTED_AT): Promise<{ file: CurrentExport; json: string; text: string }> {
  const { json, text } = await createJsonExport(db, at)
  return { file: JSON.parse(json.text), json: json.text, text: text.text }
}

const history = async (at = EXPORTED_AT): Promise<HistoryExport> => JSON.parse((await createHistoryExport(db, at)).text)

const eventsIn = (file: Pick<CurrentExport, 'months'>) => file.months.flatMap((month) => month.events ?? [])

/** The published schema lets readers ignore new fields. Here every field must be described. */
function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed)
  if (!node || typeof node !== 'object') return node
  const copy = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, closed(value)]))
  if (copy.type === 'object' && copy.properties) copy.additionalProperties = false
  return copy
}

function schemaErrors(file: unknown) {
  const { if: _condition, then: currentSections, properties, ...rest } = schema as Record<string, any>
  const isCurrent = (file as CurrentExport).kind === 'current'
  const whole = {
    ...rest,
    properties: { ...properties, ...(isCurrent ? currentSections.properties : {}) },
    required: [...rest.required, ...(isCurrent ? currentSections.required : [])],
  }
  const ajv = new Ajv2020({ strict: false, validateFormats: false })
  const problems = []
  for (const candidate of [schema, closed(whole)]) {
    const validate = ajv.compile(candidate as object)
    if (!validate(file)) problems.push(...(validate.errors ?? []))
  }
  return problems
}

beforeEach(async () => {
  await db.delete()
  await db.open()
  await loadExportFixture(db)
})

// ── Text and JSON ───────────────────────────────────────────────────────────

const number = (cell: string | undefined) =>
  cell === undefined || ['', 'unknown', 'Unavailable'].includes(cell) ? null : Number(cell)

/** Collect every value of the text export in the shape of the JSON, so the two can be compared. */
function parseText(text: string) {
  const lines = text.trimEnd().split('\n')
  const section = (start: string, end?: string) => {
    const from = lines.findIndex((line) => line.startsWith(start))
    const to = end ? lines.findIndex((line) => line.startsWith(end)) : lines.length
    return lines.slice(from + 1, to)
  }
  const table = (start: string, end?: string) =>
    section(start, end)
      .slice(1)
      .filter((line) => line !== '' && line !== 'none')
      .map((line) => line.split(' | '))
  const blocks = (rows: string[]) =>
    rows
      .join('\n')
      .trim()
      .split('\n\n')
      .map((block) => {
        const [title, ...fields] = block.split('\n')
        return {
          title,
          field: Object.fromEntries(
            fields.map((line) =>
              line
                .trim()
                .split(/: (.*)/s)
                .slice(0, 2)
            )
          ),
        }
      })
  return {
    windows: Object.fromEntries(lines[0].split(' | ').map((part) => part.split('='))),
    holdings: blocks(section('HOLDINGS', 'INVESTMENT CASH')),
    cash: blocks(section('INVESTMENT CASH', 'ALLOCATION').slice(1)),
    targets: section('ALLOCATION', 'SOURCE').filter(Boolean),
    sync: section('SOURCE', 'TRANSACTIONS (').slice(1).filter(Boolean),
    transactions: table('TRANSACTIONS (', 'DISTRIBUTIONS ('),
    payments: table('DISTRIBUTIONS (', 'DISTRIBUTIONS MONTHLY NET'),
    bySymbol: table('DISTRIBUTIONS MONTHLY NET', 'DISTRIBUTIONS MONTHLY PORTFOLIO'),
    byMonth: table('DISTRIBUTIONS MONTHLY PORTFOLIO', 'OPEN OPTIONS'),
    options: table('OPEN OPTIONS'),
  }
}

const QUALITY: Record<string, string> = {
  ok: 'Computed from recorded history',
  manual: 'Includes manual opening cost',
  not_recorded: 'Not recorded',
}

describe('text and JSON exports of the same moment', () => {
  it('contains every value of the text export', async () => {
    const { file, text } = await current()
    const parsed = parseText(text)

    expect(isMatchingPair(text, file)).toBe(true)
    expect(parsed.windows).toEqual({
      export_date: file.export.date,
      transactions_window_start: file.textExport.transactionsFrom,
      distributions_window_start: file.textExport.distributionsFrom,
    })

    expect(parsed.holdings).toHaveLength(7)
    expect(
      file.positions.map((p) => [
        p.name ? `${p.symbol} - ${p.name}` : p.symbol,
        p.source,
        p.type,
        p.currency,
        p.quantity,
        p.averageCost,
        QUALITY[p.costBasisQuality],
        p.marketValue,
        p.unrealizedPnl,
        p.unrealizedPnlPercent,
        p.bucket,
        p.fetchedAt,
        p.contract,
        p.multiplier,
      ])
    ).toEqual(
      parsed.holdings.map(({ title, field }) => [
        title,
        field.Source,
        field['Instrument type'],
        field.Currency,
        number(field.Quantity),
        number(field['Average cost']),
        field['Cost basis quality'],
        number(field['Market value']),
        number(field['Unrealized profit/loss']),
        number(field['Unrealized profit/loss (%)']),
        field['Allocation bucket'],
        field['Data fetched at'],
        field['Instrument identifier'] ?? null,
        number(field['Contract multiplier']),
      ])
    )

    expect(
      file.cash.map((c) => [
        `${c.source} / ${c.currency}`,
        c.segment === 'overall' ? 'Overall / unspecified' : c.segment,
        c.balance,
        c.fetchedAt,
      ])
    ).toEqual(
      parsed.cash.map(({ title, field }) => [
        title,
        field.Segment,
        number(field['Cash balance']),
        field['Data fetched at'],
      ])
    )
    expect(
      file.buckets.map((b) => `${b.name}: ${b.targetPercent === null ? 'No target set' : `${b.targetPercent}%`}`)
    ).toEqual(parsed.targets)
    expect(file.sync.map((s) => `${s.source} / ${s.category}: ${s.status} at ${s.lastAttemptAt}`)).toEqual(parsed.sync)

    const rates = new Map(file.fx.toUsd.map((fx) => [`${fx.date}|${fx.currency}`, fx.rate]))
    const jsonRows = eventsIn(file).flatMap((event) =>
      event.records.map((r) =>
        JSON.stringify([
          r.date,
          event.source,
          r.type,
          r.symbol,
          r.quantity,
          r.price,
          r.currency,
          r.grossAmount,
          r.fees,
          r.netAmount,
          r.currency === 'USD' ? null : rates.get(`${r.date}|${r.currency}`),
          r.note,
        ])
      )
    )
    expect(parsed.transactions.length).toBeGreaterThan(10)
    for (const cells of parsed.transactions) {
      const [date, source, type, symbol, quantity, price, currency, gross, fees, net, rate, note] = cells
      const expected = [
        date,
        source,
        type,
        symbol || null,
        ...[quantity, price].map(number),
        currency,
        ...[gross, fees, net, rate].map(number),
        note || null,
      ]
      expect(jsonRows).toContain(JSON.stringify(expected))
    }

    const { payments, monthlyNetBySymbol, monthlyNetUsd } = file.distributions
    expect(
      payments.map((p) => [p.payDate, p.symbol, p.grossAmount, p.withholdingTax, p.netAmount, p.currency])
    ).toEqual(
      parsed.payments.map(([date, symbol, gross, tax, net, currency]) => [
        date,
        symbol === 'unknown' ? null : symbol,
        ...[gross, tax, net].map(number),
        currency,
      ])
    )
    expect(monthlyNetBySymbol.map((m) => [m.month, m.symbol ?? 'unknown', m.currency, m.netAmount])).toEqual(
      parsed.bySymbol.map(([month, symbol, currency, net]) => [month, symbol, currency, number(net)])
    )
    expect(
      monthlyNetUsd.map((m) => [
        m.month,
        m.netAmountUsd,
        m.currenciesLeftOut.length ? `excludes ${m.currenciesLeftOut.join(', ')} (no cached FX rate)` : '',
      ])
    ).toEqual(parsed.byMonth.map(([month, net, note]) => [month, number(net), note ?? '']))

    const assigned = ({ kind, grossCashRequired, sharesMissing }: Record<string, unknown>) =>
      kind === 'put'
        ? String(grossCashRequired)
        : kind === 'covered_call'
          ? '0 (covered call; delivers shares)'
          : `unknown (call short ${sharesMissing} shares at assignment)`
    const options = new Map(file.positions.flatMap((p) => (p.option ? [[p.contract, p.option] as const] : [])))
    expect(parsed.options).toHaveLength(options.size)
    for (const [contract, side, contracts, strike, expiry, costBasis, mark, required] of parsed.options) {
      const option = options.get(contract)!
      expect([option.side, option.contracts, option.strike, option.expiry, option.costBasis, option.mark]).toEqual([
        side,
        number(contracts),
        number(strike),
        expiry,
        number(costBasis),
        number(mark),
      ])
      expect(assigned(option.ifAssigned)).toBe(required)
    }
  })

  it('gives each trade one amount, although the text shows its commission twice', async () => {
    const { file, text } = await current()
    const lines = parseText(text).transactions.filter(([date]) => date === '2026-12-21')
    expect(lines.reduce((sum, cells) => sum + Number(cells[9]), 0)).toBeCloseTo(-6003.98)
    const [trade] = eventsIn(file).filter(({ date }) => date === '2026-12-21')
    expect(trade).toMatchObject({ type: 'BUY', netAmount: -6001.99, fees: 1.99 })
    expect(trade.records).toHaveLength(3)
  })

  it('describes a closed option as the text does, although its expiry is still ahead', async () => {
    const identifier = 'SGOV  270319C00105000'
    const [example] = await db.brokerageTransactions.where('id').equals('private-fill-2').toArray()
    const option = { ...example, symbol: 'SGOV', identifier }
    await db.brokerageTransactions.bulkAdd([
      { ...option, id: 'private-fill-7', action: 'SELL', executedAt: '2026-12-14T16:00:00.000Z' },
      { ...option, id: 'private-fill-8', action: 'BUY', executedAt: '2026-12-16T16:00:00.000Z' },
    ])

    const { file, text } = await current()
    const lines = parseText(text).transactions.filter((cells) => cells[3] === identifier)
    for (const months of [file, await history()]) {
      const records = eventsIn(months)
        .flatMap((event) => event.records)
        .filter(({ symbol }) => symbol === identifier)
      expect(records.map(({ type }) => type)).toEqual(['OPTION_CLOSE', 'OPTION_OPEN'])
      expect(records.map(({ date, type, note }) => [date, type, note])).toEqual(
        lines.map((cells) => [cells[0], cells[2], cells[11]])
      )
      for (const { note } of records) expect(note).not.toContain('expired')
    }
  })

  it('does not take a file of another moment for a pair', async () => {
    const { text } = await current()
    const { file } = await current(new Date('2026-12-24T01:06:00.000Z'))
    expect(isMatchingPair(text, file)).toBe(false)
  })
})

// ── Contents ────────────────────────────────────────────────────────────────

describe('current export', () => {
  it('follows the published schema, and the schema describes every field', async () => {
    expect(schemaErrors((await current()).file)).toEqual([])
    expect(schemaErrors(await history())).toEqual([])
    await loadSyntheticProfile(db)
    expect(schemaErrors((await current(new Date('2026-06-30T12:00:00.000Z'))).file)).toEqual([])
  })

  it('works for an empty profile and creates the key once', async () => {
    await db.transaction('rw', db.tables, async () => {
      for (const table of db.tables) await table.clear()
    })
    const { file } = await current()
    expect(schemaErrors(file)).toEqual([])
    expect(file.positions).toEqual([])
    expect(file.months).toHaveLength(1)
    const [identity] = await db.exportIdentity.toArray()
    expect(identity.key).toMatch(/^[0-9a-f]{64}$/)
    expect((await current()).file.export.idSpace).toBe(file.export.idSpace)
    expect(await db.exportIdentity.toArray()).toEqual([identity])
  })

  it('counts overlapping cash once and says what the total leaves out', async () => {
    const { file } = await current()
    const usd = file.cash.filter(({ source, currency }) => source === 'tiger' && currency === 'USD')
    expect(usd.map(({ segment, countedInTotal }) => [segment, countedInTotal])).toEqual([
      ['overall', false],
      ['SEC', true],
    ])
    expect(file.totals.complete).toBe(false)
    // 36600 + 30150 - 180 - 95 - 20 + 4500 in holdings; 5200.5 + 250 + 1350 SGD in cash
    expect(file.totals.valued[0]).toEqual({ currency: 'USD', total: 77405.5, holdings: 70955, cash: 6450.5 })
    const missing = file.unresolved.filter(({ leftOutOfTotal }) => leftOutOfTotal)
    expect(missing.map(({ kind }) => kind).sort()).toEqual(['missing_cash', 'missing_mark'])
    const unpriced = file.positions.find(({ symbol }) => symbol === '02800')!
    expect(unpriced).toMatchObject({ marketValue: null, valueInTotal: null, valueInTotalUsd: null })
    expect(missing.find(({ kind }) => kind === 'missing_mark')!.positionIds).toEqual([unpriced.id])
  })

  it('leaves totals unknown without an exchange rate, instead of too low', async () => {
    await db.portfolioObservations.clear()
    await db.fxRates.clear()
    const { file } = await current()
    expect(file.snapshot).toBeNull()
    expect(file.totals.complete).toBe(false)
    expect(file.totals.valued.every(({ total }) => total === null)).toBe(true)
    expect(file.unresolved.map(({ kind }) => kind)).toContain('missing_fx')
  })

  it('names the recorded snapshot only while the holdings are the same', async () => {
    const { file } = await current()
    expect(file.snapshot).toMatchObject({ valuationDate: '2026-12-23', status: 'partial' })
    expect(file.fx.snapshot).toMatchObject({ date: '2026-12-23', rates: { USD: 1, SGD: 1.35, HKD: 7.8 } })
    await db.brokeragePositions.toCollection().modify((position) => {
      if (position.symbol === 'BTC') position.quantity = 0.06
    })
    expect((await current()).file.snapshot).toBeNull()
  })

  it.each([
    ['settled cash', 'cash', { settledCash: 0 }],
    ['a limit that was unknown', 'cash', { withdrawableCash: 0 }],
    ['the margin', 'cash', { initialMargin: 100 }],
    ['the price behind the same market value', 'holding', { latestPrice: 306 }],
    ['the multiplier', 'holding', { multiplier: 10 }],
  ])('does not name the snapshot once this changed: %s', async (_, kind, change) => {
    await db.brokerageAccounts.update('private-tiger-USD-SEC', { settledCash: 5000 })
    await db.portfolioObservationCash
      .filter(({ accountId }) => accountId === 'private-tiger-USD-SEC')
      .modify({ settledCash: 5000 })
    expect((await current()).file.snapshot).not.toBeNull()
    const table: Table = kind === 'cash' ? db.brokerageAccounts : db.brokeragePositions
    const id = kind === 'cash' ? 'private-tiger-USD-SEC' : 'private-tiger-VTI-STK'
    expect(await table.update(id, change)).toBe(1)
    expect((await current()).file.snapshot).toBeNull()
  })

  it('does not present unassigned cash as cash that can be spent', async () => {
    const usd = async () =>
      (await current()).file.allocations.cash.find((c) => c.asset.segment === 'SEC' && c.currency === 'USD')!
    expect((await usd()).spendable).toEqual({
      status: 'unknown',
      atMost: 2935,
      notKnown: ['settled', 'withdrawable', 'open_orders'],
    })

    await db.strategyEntries.clear()
    await db.brokerageAccounts.put({
      ...(await db.brokerageAccounts.get('private-tiger-USD-SEC'))!,
      cashBalance: 10000,
      settledCash: 0,
      withdrawableCash: 0,
      availableCash: undefined,
      lockedCash: undefined,
    })
    expect(await usd()).toMatchObject({
      state: 'ok',
      allocationHeadroom: 10000,
      spendable: { status: 'unknown', atMost: 0, notKnown: ['broker_available', 'locked', 'open_orders'] },
    })
    expect(CURRENT_GUIDE.join(' ')).toContain('Do not size an order from allocationHeadroom')
  })

  describe('reconciliation', () => {
    const cash = (id: string, segType: string, currency: string, balance?: number) => ({
      observationId: id,
      accountId: `private-tiger-${currency}-${segType}`,
      source: 'tiger',
      currency,
      segType,
      ...(balance !== undefined && { balance }),
    })
    async function addOpening() {
      const first = 'observation:private-0'
      const second = 'observation:private-1'
      await db.portfolioObservations.add({
        ...(await db.portfolioObservations.get(second))!,
        id: first,
        capturedAt: '2026-12-18T22:00:00.000Z',
        valuationDate: '2026-12-18',
      })
      await db.portfolioObservationCash.bulkAdd([
        cash(first, 'SEC', 'USD', 11000),
        cash(second, 'SEC', 'USD', 5306.51),
        cash(first, 'FUND', 'USD', 1000),
        cash(second, 'FUND', 'USD', 3000),
        cash(first, 'SEC', 'SGD', 50),
        cash(second, 'SEC', 'SGD'),
      ])
    }

    it('says so when nothing was compared', async () => {
      const { file } = await current()
      expect(file.reconciliation).toMatchObject({ status: 'not_available', rows: [] })
      expect(file.unresolved.map(({ kind }) => kind)).toContain('no_balance_check')
    })

    it('keeps an unexplained difference unresolved after the balance is back', async () => {
      await db.brokerageFundDetails.clear()
      await db.brokerageTransactions.clear()
      const base = (await db.portfolioObservations.get('observation:private-1'))!
      await db.portfolioObservations.delete(base.id)
      const days = ['15', '16', '17', '18'].map((day, i) => [day, i === 1 ? 1050 : 1000] as const)
      for (const [day, balance] of days) {
        const id = `observation:private-${day}`
        const date = `2026-12-${day}`
        await db.portfolioObservations.add({ ...base, id, capturedAt: `${date}T22:00:00.000Z`, valuationDate: date })
        await db.portfolioObservationCash.add(cash(id, 'SEC', 'USD', balance))
      }
      const { file } = await current()
      expect(file.reconciliation.rows).toMatchObject([{ status: 'matches' }])
      expect(file.reconciliation.differences).toMatchObject([
        { status: 'unexplained', amount: 50, matchedAgain: { valuationDate: '2026-12-17' } },
      ])
      expect(file.unresolved.filter(({ kind }) => kind === 'older_balance_difference')).toMatchObject([
        {
          message:
            'From 2026-12-16 until before 2026-12-17, Tiger SEC had 50 more USD cash than the events explain. An event may be missing or wrong.',
        },
      ])
    })

    it('names the entries behind a timing difference and keeps older differences', async () => {
      await addOpening()
      const second = (await db.portfolioObservations.get('observation:private-1'))!
      const snapshot = async (id: string, date: string, balance: number) => {
        await db.portfolioObservations.add({
          ...second,
          id: `observation:private-${id}`,
          capturedAt: `${date}T22:00:00.000Z`,
          valuationDate: date,
        })
        await db.portfolioObservationCash.add(cash(`observation:private-${id}`, 'SEC', 'USD', balance))
      }
      // 11 are missing since the 16th. The dividend dated the 21st is already in the balance of the 17th.
      await snapshot('a', '2026-12-15', 1000)
      await snapshot('b', '2026-12-16', 989)
      await db.brokerageFundDetails.add({
        id: 'private-early',
        source: 'tiger',
        rawType: 'Dividend',
        classifiedType: 'DIVIDEND',
        amount: 77.7,
        currency: 'USD',
        businessDate: '2026-12-19',
        segType: 'SEC',
      })
      await db.portfolioObservationCash
        .where('observationId')
        .equals('observation:private-0')
        .filter((row) => row.segType === 'SEC' && row.currency === 'USD')
        .modify({ balance: 989 + 77.7 })
      await db.portfolioObservationCash
        .where('observationId')
        .equals('observation:private-1')
        .filter((row) => row.segType === 'SEC' && row.currency === 'USD')
        .modify({ balance: 989 + 77.7 - 5693.49 })

      const { file, json } = await current()
      expect(schemaErrors(file)).toEqual([])
      expect(json).not.toContain('private-early')
      const early = eventsIn(file).find(({ netAmount }) => netAmount === 77.7)!
      const events = [{ eventId: early.id, bookedOn: ['2026-12-19'], amount: 77.7 }]
      const row = file.reconciliation.rows.find((r) => r.segment === 'SEC' && r.currency === 'USD')!
      expect(row).toMatchObject({ status: 'difference', residual: -77.7, timing: { status: 'timing', events } })
      const differences = file.reconciliation.differences.filter(({ kind }) => kind === 'cash')
      expect(differences).toMatchObject([
        {
          status: 'timing',
          amount: 77.7,
          firstSeen: { valuationDate: '2026-12-18' },
          matchedAgain: { valuationDate: '2026-12-22' },
          events,
        },
        { status: 'unexplained', amount: -11, firstSeen: { valuationDate: '2026-12-16' }, matchedAgain: null },
      ])
      const kinds = file.unresolved.map(({ kind }) => kind)
      expect(kinds).toContain('older_balance_difference')
      // Settled by timing, so only the holdings that this fixture leaves out are open
      const open = file.unresolved.filter(({ kind }) => kind === 'balance_difference')
      expect(open.filter(({ message }) => message.includes('cash'))).toEqual([])
    })

    it('names the compared snapshots and keeps what could not be checked', async () => {
      await addOpening()
      const { file } = await current()
      expect(schemaErrors(file)).toEqual([])
      const { opening, closing, status, isCurrent, rows } = file.reconciliation
      expect(status).toBe('compared')
      expect(opening!.valuationDate).toBe('2026-12-18')
      expect(closing!.valuationDate).toBe('2026-12-22')
      // The latest snapshot is partial, so the check ends earlier than the holdings in the file
      expect(file.snapshot!.valuationDate).toBe('2026-12-23')
      expect(closing!.snapshotId).not.toBe(file.snapshot!.id)
      expect(isCurrent).toBe(false)

      const row = (segment: string, currency: string) =>
        rows.find((r) => r.kind === 'cash' && r.segment === segment && r.currency === currency)!
      const trade = eventsIn(file).find(({ date }) => date === '2026-12-21')!
      expect(row('SEC', 'USD')).toMatchObject({ status: 'matches', knownChange: -5693.49, residual: 0 })
      expect(row('SEC', 'USD').eventIds).toContain(trade.id)
      expect(row('FUND', 'USD')).toMatchObject({ status: 'not_covered', opening: 1000, closing: 3000, residual: 2000 })
      expect(row('SEC', 'SGD')).toMatchObject({ status: 'unknown', closing: null, residual: null })
      expect(file.unresolved.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining(['balance_not_covered', 'balance_unknown', 'balance_check_older'])
      )
    })
  })

  it('links events of a repeated entry to one record and says why they count', async () => {
    const [dividend] = await db.brokerageFundDetails.where('id').equals('private-entry-D1').toArray()
    await db.brokerageFundDetails.put({ ...dividend, repeatIds: ['private-repeat'] })
    const repeated = async () => {
      const { file, json } = await current()
      expect(schemaErrors(file)).toEqual([])
      expect(json).not.toContain('private-repeat')
      return eventsIn(file).flatMap(({ records }) => records.filter((record) => record.repeats))
    }
    expect(await repeated()).toMatchObject([{ repeats: { sent: 2, counted: 1, reason: 'open' } }])

    await refreshPortfolioEvents(db)
    const { events } = await loadPortfolioEvents(db)
    await saveCorrection(db, events.find(({ id }) => id === 'cash:private-entry-D1')!, {
      changes: {},
      decision: 'count_all',
    })
    const records = await repeated()
    expect(records).toMatchObject(Array(2).fill({ repeats: { sent: 2, counted: 2, reason: 'user' } }))
    expect(records[0].id).toBe(records[1].id)
  })

  it('gives each tax entry and refund its own date, next to the grouped payment', async () => {
    const [dividend] = await db.brokerageFundDetails.where('id').equals('private-entry-D1').toArray()
    await db.brokerageFundDetails.bulkAdd(
      (
        [
          ['G1', '2026-11-29', 100, 'DIVIDEND'],
          ['G2', '2026-11-29', -30, 'DIVIDEND_TAX'],
          ['G3', '2026-12-01', 20, 'DIVIDEND_TAX'],
        ] as const
      ).map(([id, businessDate, amount, classifiedType]) => ({
        ...dividend,
        id: `private-entry-${id}`,
        symbol: 'VTI',
        businessDate,
        amount,
        classifiedType,
      }))
    )
    const { file } = await current()
    const payment = file.distributions.payments.find(({ payDate }) => payDate === '2026-11-29')!
    expect(payment).toMatchObject({ grossAmount: 100, withholdingTax: 10, netAmount: 90 })
    expect(payment.entries.map(({ date, kind, amount }) => [date, kind, amount])).toEqual([
      ['2026-11-29', 'dividend', 100],
      ['2026-11-29', 'withholding', -30],
      ['2026-12-01', 'refund', 20],
    ])
    const events = eventsIn(file)
    for (const { eventId, date, amount } of payment.entries) {
      expect(events.find(({ id }) => id === eventId)).toMatchObject({ date, netAmount: amount })
    }
  })

  it('says which option multiplier it used', async () => {
    const options = async () => {
      const { file } = await current()
      const assumed = file.unresolved.filter(({ kind }) => kind === 'multiplier_assumed')
      return { put: file.positions.find((p) => p.contract === PUT)!, assumed }
    }
    const setMultiplier = (multiplier?: number) =>
      db.brokeragePositions.where('id').equals(`private-tiger-${PUT}-OPT`).modify({ multiplier })
    const others = (await options()).assumed.length

    await setMultiplier(undefined)
    const missing = await options()
    expect(missing.put.multiplier).toBeNull()
    expect(missing.put.option).toMatchObject({
      multiplier: 100,
      multiplierSource: 'assumed',
      ifAssigned: { grossCashRequired: 28000 },
    })
    expect(missing.assumed).toHaveLength(others + 1)
    expect(missing.assumed.flatMap(({ positionIds }) => positionIds)).toContain(missing.put.id)

    await setMultiplier(10)
    expect((await options()).put.option).toMatchObject({
      multiplier: 10,
      multiplierSource: 'broker',
      ifAssigned: { grossCashRequired: 2800 },
    })
  })

  it('lists data problems and open questions of recent months', async () => {
    const { file } = await current()
    const kinds = file.unresolved.map(({ kind }) => kind)
    expect(kinds).toEqual(expect.arrayContaining(['no_broker_total', 'sync_failed', 'unclassified', 'no_fill']))
    const question = file.unresolved.find(({ kind }) => kind === 'unclassified')!
    expect(eventsIn(file).find(({ id }) => id === question.eventId)).toMatchObject({ date: '2026-12-15' })
    expect(question.month).toBe('2026-12')
    expect(new Set(file.unresolved.map(({ id }) => id)).size).toBe(file.unresolved.length)
  })

  it('lists a trade with several cash entries as one question', async () => {
    const [fill] = await db.brokerageTransactions.where('id').equals('private-fill-1').toArray()
    const [entry] = await db.brokerageFundDetails.where('id').equals('private-entry-T1').toArray()
    const executedAt = '2026-12-17T15:30:00.000Z'
    await db.brokerageTransactions.add({ ...fill, id: 'private-fill-9', symbol: 'QQQ', executedAt })
    const part = { ...entry, symbol: 'QQQ', businessDate: '2026-12-17', quantity: undefined, price: undefined }
    await db.brokerageFundDetails.bulkAdd([
      { ...part, id: 'private-entry-Q1', amount: -2500 },
      { ...part, id: 'private-entry-Q2', amount: -1500 },
    ])

    const { file } = await current()
    const questions = file.unresolved.filter(({ kind }) => kind === 'possible_same_trade')
    expect(questions).toHaveLength(1)
    const trade = eventsIn(file).find(({ id }) => id === questions[0].eventId)!
    expect(trade).toMatchObject({ symbol: 'QQQ', quantity: 20, review: ['possible_same_trade'] })
    expect(new Set(file.unresolved.map(({ id }) => id)).size).toBe(file.unresolved.length)
  })

  it('splits the portfolio over strategies without changing the total', async () => {
    const { file } = await current()
    const { values, holdings, cash, income, outside } = file.allocations
    expect(values.reduce((sum, { valueUsd }) => sum + valueUsd!, 0)).toBeCloseTo(file.totals.valued[0].total!)
    expect(holdings).toHaveLength(1)
    expect(holdings[0]).toMatchObject({ quantity: 300, unassignedUnits: 20, state: 'ok' })
    expect(holdings[0].parts.map(({ units }) => units)).toEqual([200, 80])
    expect(holdings[0].positionIds).toEqual([file.positions.find((p) => p.symbol === 'SGOV' && p.type === 'STK')!.id])
    const reserve = cash.find(({ assigned }) => assigned !== 0)!
    expect(reserve).toMatchObject({ assigned: 2065, earmarked: 65, protected: 2000, encumbered: 2000 })
    expect(income).toMatchObject([{ received: 105, paidOut: 40, retained: 65 }])
    expect(outside).toMatchObject([{ amount: 8000, asOf: '2026-12-20', countedInTotal: false }])
    const entries = file.months.flatMap((month) => month.strategyEntries ?? [])
    expect(entries).toHaveLength(5)
    const paid = eventsIn(file).find(({ type, date }) => type === 'DIVIDEND' && date === '2026-12-05')!
    expect(entries.filter(({ eventId }) => eventId === paid.id)).toHaveLength(2)
  })

  it('describes options, with the cash or shares an assignment needs', async () => {
    const { file } = await current()
    const option = (contract: string) => file.positions.find((p) => p.contract === contract)!.option!
    expect(option(PUT)).toMatchObject({ right: 'put', ifAssigned: { kind: 'put', grossCashRequired: 28000 } })
    // 4 contracts need 400 shares and 300 are held
    expect(option(UNCOVERED_CALL).ifAssigned).toEqual({
      kind: 'uncovered_call',
      grossCashRequired: null,
      sharesMissing: 100,
    })
  })
})

describe('privacy', () => {
  it('exports no raw IDs, notes, descriptions, keys or error messages', async () => {
    const all = (await current()).json + JSON.stringify(await history())
    expect(all).not.toMatch(/private|observation:|trade:|cash:|bucket_/)
  })

  it('exports no description that the broker adapter took for a symbol', async () => {
    const clean = JSON.stringify([(await current()).json, await history()])
    expect(clean).toContain('"symbol\\": \\"SGOV')
    const rows = [
      ['Dividend', 'TRANSFER FROM ACCOUNT 12345678'],
      ['Dividend Tax', 'TRANSFER FROM ACCOUNT 12345678'],
      ['Dividend Tax', '87654321-JOHN'],
      ['Dividend', 'JOHN'],
      ['Commission', 'JOHN'],
      ['Transfer', 'JOHN'],
      ['Trade', 'JOHN'],
      ['Trade', 'Seller JOHN 12345678'],
      ['Trade', 'Buy-87654321'],
      ['Trade', 'Sell-XDTE'],
      ['Dividend', 'XDTE-DIVIDEND'],
    ].map(
      ([type, desc], id) => adaptFundDetail({ id, type, desc, amount: 7 + id, businessDate: '2026-12-09' } as never)!
    )
    expect(rows[0].symbol).toBe('TRANSFER FROM ACCOUNT 12345678')
    await db.brokerageFundDetails.bulkAdd(rows)

    const { file, json } = await current()
    const all = json + JSON.stringify(await history())
    expect(all).not.toMatch(/ACCOUNT|JOHN|12345678|87654321|SELLER/)
    expect(schemaErrors(file)).toEqual([])
    // The payments stay, and a ticker that the ledger traded is kept
    const paid = file.distributions.payments.filter(({ payDate }) => payDate === '2026-12-09')
    expect(paid.map(({ symbol, netAmount }) => [symbol, netAmount]).sort()).toEqual([
      [null, 10],
      [null, 15],
      [null, 9],
      ['XDTE', 17],
    ])
  })

  it('reads the key and the records in one step, so a restore cannot come between them', async () => {
    const before = await current()
    const backup = JSON.parse(JSON.stringify(await buildBackupPayload(db)))
    backup.exportIdentity[0].key = 'another-key'
    backup.brokeragePositions = []
    const [{ json }] = await Promise.all([
      createJsonExport(db, EXPORTED_AT),
      importBackupPayload(db, normalizeBackupForImport(backup)),
    ])
    const during = JSON.parse(json.text) as CurrentExport
    const after = (await current()).file
    expect(after.export.idSpace).not.toBe(before.file.export.idSpace)
    expect(after.positions).toEqual([])
    const isOld = during.export.idSpace === before.file.export.idSpace
    expect(during.positions).toHaveLength(isOld ? 7 : 0)
  })

  it('gives the same file for the same data, and other codes for another key', async () => {
    const first = await current()
    expect((await current()).json).toBe(first.json)
    await db.exportIdentity.update('portfolio', { key: 'another-key' })
    const other = await current()
    expect(other.file.export.idSpace).not.toBe(first.file.export.idSpace)
    expect(eventsIn(other.file).some(({ id }) => first.json.includes(id))).toBe(false)
  })

  it('keeps the codes after a backup and restore', async () => {
    const before = await current()
    const backup = JSON.parse(JSON.stringify(await buildBackupPayload(db)))
    const rates = await db.fxRates.toArray()
    await db.delete()
    await db.open()
    await importBackupPayload(db, normalizeBackupForImport(backup))
    // Backups leave out cached rates
    await db.fxRates.bulkAdd(rates)
    expect((await current()).json).toBe(before.json)
  })
})

// ── Reading several exports ─────────────────────────────────────────────────

describe('sample reader', () => {
  const LATER = new Date('2027-02-20T01:00:00.000Z')
  const ids = (store: Parameters<typeof allEvents>[0]) => allEvents(store).map(({ id }) => id)

  /** A late correction, a new entry, and no export in between */
  async function changeLater() {
    await db.brokerageFundDetails.update('private-entry-T5', { amount: -24000.5 })
    const [example] = await db.brokerageFundDetails.where('id').equals('private-entry-M1').toArray()
    await db.brokerageFundDetails.add({ ...example, id: 'private-entry-M2', businessDate: '2027-02-03' })
  }

  it('reads overlapping exports without repeating an event', async () => {
    const first = await readExport(emptyStore(), await history())
    expect(first.gaps).toEqual([])
    const count = ids(first.store).length
    expect(count).toBe(eventsIn(await history()).length)

    const second = await readExport(first.store, (await current(new Date('2026-12-24T09:00:00.000Z'))).file)
    expect(second.gaps).toEqual([])
    expect(ids(second.store)).toHaveLength(count)
    expect(new Set(ids(second.store)).size).toBe(count)
  })

  it('names exactly the months that are missing or were corrected, and a history file fills them', async () => {
    const { store } = await readExport(emptyStore(), await history())
    await changeLater()
    const behind = await readExport(store, (await current(LATER)).file)
    // February was corrected; December has more gaps now than when it was exported
    expect(behind.gaps).toEqual(['2026-02', '2026-12'])
    expect(new Set(ids(behind.store)).size).toBe(ids(behind.store).length)

    const caughtUp = await readExport(behind.store, await history(LATER))
    expect(caughtUp.gaps).toEqual([])
    const fresh = await readExport(emptyStore(), await history(LATER))
    expect(caughtUp.store.months).toEqual(fresh.store.months)
  })

  it('keeps the code of an event whose amount was corrected', async () => {
    const find = async (at: Date) => eventsIn(await history(at)).find(({ date }) => date === '2026-02-10')!
    const before = await find(EXPORTED_AT)
    await changeLater()
    const after = await find(LATER)
    expect(after.id).toBe(before.id)
    expect(after.netAmount).not.toBe(before.netAmount)
  })

  it('reports every older month when it starts with a current file', async () => {
    const { file } = await current()
    const { gaps } = await readExport(emptyStore(), file)
    expect(gaps).toEqual(file.months.flatMap(({ month, included }) => (included ? [] : [month])).sort())
    // Months without events are listed too, so none can go missing unnoticed
    expect(file.months).toHaveLength(11)
  })

  it('does not let an older file replace newer months', async () => {
    const old = await history()
    await changeLater()
    const { store } = await readExport(emptyStore(), await history(LATER))
    const again = await readExport(store, old)
    expect(again.gaps).toEqual([])
    expect(again.store).toEqual(store)
  })

  it('ignores unknown fields and refuses other formats and versions', async () => {
    const { file } = await current()
    const months = await Promise.all(
      file.months.map(async ({ contentHash: _, open, eventCount, included, ...content }) => {
        const newer = { ...content, somethingNew: 1 }
        return { ...newer, contentHash: await contentHash(newer), open, eventCount, included }
      })
    )
    const newer = { ...file, schemaVersion: '2.9', somethingNew: {}, months }
    expect((await readExport(emptyStore(), newer)).gaps).toEqual((await readExport(emptyStore(), file)).gaps)
    await expect(readExport(emptyStore(), { ...file, schemaVersion: '3.0' })).rejects.toThrow(
      'version 3.0 is not supported'
    )
    await expect(readExport(emptyStore(), { version: 9 })).rejects.toThrow('not a Lokfi portfolio export')
  })

  it('uses nothing from an inconsistent file', async () => {
    const good = await history()
    const { store } = await readExport(emptyStore(), good)
    const stored = structuredClone(store)
    const change = (edit: (file: HistoryExport) => void) => {
      const file = structuredClone(good)
      edit(file)
      return file
    }
    const at = (file: HistoryExport, month: string) => file.months.findIndex((m) => m.month === month)
    const broken: Array<[string, HistoryExport]> = [
      ['2026-11 is not listed', change((file) => file.months.splice(at(file, '2026-11'), 1))],
      ['coverage', change((file) => file.months.pop())],
      ['listed twice', change((file) => file.months.push(file.months[0]))],
      ['wrong number of events', change((file) => Object.assign(file.months[0], { events: [] }))],
      ['does not match its hash', change((file) => Object.assign(file.months[0].events![0], { netAmount: 1 }))],
      ['leaves out', change((file) => Object.assign(file.months[3], { included: false }))],
    ]
    const twice = change((file) => file.months[1].events!.push(file.months[0].events![0]))
    const { contentHash: _, open, eventCount, included, ...content } = twice.months[1]
    twice.months[1] = {
      ...content,
      contentHash: await contentHash(content),
      open,
      eventCount: eventCount + 1,
      included,
    } as (typeof twice.months)[number]
    broken.push(['repeats an event', twice])
    for (const [message, file] of broken) await expect(readExport(store, file)).rejects.toThrow(message)
    expect(store).toEqual(stored)
  })

  it('gives the same result from the files alone, in any order', async () => {
    const files: unknown[] = [await history(), (await current()).file]
    await changeLater()
    files.push((await current(LATER)).file, await history(LATER))
    const fresh = await readExport(emptyStore(), files[3])
    for (const order of [files, [...files].reverse()]) {
      const { store, gaps } = await readAll(order)
      expect(gaps).toEqual([])
      expect(allEvents(store).length).toBe(allEvents(fresh.store).length)
      expect(store.months).toEqual(fresh.store.months)
    }
  })

  it('starts again when the codes changed', async () => {
    const { store } = await readExport(emptyStore(), await history())
    await db.exportIdentity.update('portfolio', { key: 'another-key' })
    const { store: next, gaps } = await readExport(store, (await current(LATER)).file)
    expect(gaps).toContain('2026-02')
    expect(ids(next).some((id) => ids(store).includes(id))).toBe(false)
  })
})
