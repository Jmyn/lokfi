import 'fake-indexeddb/auto'
import Ajv2020 from 'ajv/dist/2020'
import { beforeEach, describe, expect, it } from 'vitest'
import { EXPORTED_AT, PUT, UNCOVERED_CALL, loadExportFixture } from '../../../test/exportFixture'
import { loadSyntheticProfile } from '../../../test/syntheticProfile'
import { adaptFundDetail } from '../../brokerage/tiger/tiger-adapter'
import { buildBackupPayload, importBackupPayload, normalizeBackupForImport } from '../../db/backup'
import { db } from '../../db/db'
import type { CurrentExport, HistoryExport } from './buildJsonExport'
import { createHistoryExport, createJsonExport } from './index'
import schema from './portfolio-export-v2.schema.json'
import { allEvents, emptyStore, isMatchingPair, readExport } from './sampleReader'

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

    const assigned = ({ kind, cashRequired, sharesMissing }: Record<string, unknown>) =>
      kind === 'put'
        ? String(cashRequired)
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
    expect(option(PUT)).toMatchObject({ right: 'put', ifAssigned: { kind: 'put', cashRequired: 28000 } })
    // 4 contracts need 400 shares and 300 are held
    expect(option(UNCOVERED_CALL).ifAssigned).toEqual({
      kind: 'uncovered_call',
      cashRequired: null,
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
    const first = readExport(emptyStore(), await history())
    expect(first.gaps).toEqual([])
    const count = ids(first.store).length
    expect(count).toBe(eventsIn(await history()).length)

    const second = readExport(first.store, (await current(new Date('2026-12-24T09:00:00.000Z'))).file)
    expect(second.gaps).toEqual([])
    expect(ids(second.store)).toHaveLength(count)
    expect(new Set(ids(second.store)).size).toBe(count)
  })

  it('names exactly the months that are missing or were corrected, and a history file fills them', async () => {
    const { store } = readExport(emptyStore(), await history())
    await changeLater()
    const behind = readExport(store, (await current(LATER)).file)
    // February was corrected; December has more gaps now than when it was exported
    expect(behind.gaps).toEqual(['2026-02', '2026-12'])
    expect(new Set(ids(behind.store)).size).toBe(ids(behind.store).length)

    const caughtUp = readExport(behind.store, await history(LATER))
    expect(caughtUp.gaps).toEqual([])
    const fresh = readExport(emptyStore(), await history(LATER))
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
    const { gaps } = readExport(emptyStore(), file)
    expect(gaps).toEqual(file.months.flatMap(({ month, included }) => (included ? [] : [month])).sort())
    // Months without events are listed too, so none can go missing unnoticed
    expect(file.months).toHaveLength(11)
  })

  it('does not let an older file replace newer months', async () => {
    const old = await history()
    await changeLater()
    const { store } = readExport(emptyStore(), await history(LATER))
    const again = readExport(store, old)
    expect(again.gaps).toEqual([])
    expect(again.store).toEqual(store)
  })

  it('ignores unknown fields and refuses other formats and versions', async () => {
    const { file } = await current()
    const months = file.months.map((month) => ({ ...month, somethingNew: 1 }))
    expect(readExport(emptyStore(), { ...file, schemaVersion: '2.9', somethingNew: {}, months }).gaps).toEqual(
      readExport(emptyStore(), file).gaps
    )
    expect(() => readExport(emptyStore(), { ...file, schemaVersion: '3.0' })).toThrow('version 3.0 is not supported')
    expect(() => readExport(emptyStore(), { version: 9 })).toThrow('not a Lokfi portfolio export')
  })

  it('starts again when the codes changed', async () => {
    const { store } = readExport(emptyStore(), await history())
    await db.exportIdentity.update('portfolio', { key: 'another-key' })
    const { store: next, gaps } = readExport(store, (await current(LATER)).file)
    expect(gaps).toContain('2026-02')
    expect(ids(next).some((id) => ids(store).includes(id))).toBe(false)
  })
})
