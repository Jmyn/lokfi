import { describe, expect, it } from 'vitest'
import { ParseError } from '../../../types'
import { AmexCreditPdfParser } from './AmexCreditPdfParser'

const parser = new AmexCreditPdfParser()
const table = 'Details   Foreign Spending   Amount S$'
const header = `The True Cashback Card
americanexpress.com/sg
Statement of Account
Prepared for   Membership Number   Date
TEST USER   XXXX-XXXXXX-12345   02.01.2026
Opening Balance S$   New Credits S$   New Debits S$   Closing Balance S$   Minimum payment S$`

const statement = `${header}
20.00   -   31.10 +   1,031.00   =   1,019.90  50.00
${table}
04.12.25   PAYMENT BY TELEPHONE/INTERNET BANKING 20.00
CR
07.12.25   SAMPLE SHOP   SINGAPORE 1,031.00
Total of New Transactions for TEST USER 1,031.00
OTHER ACCOUNT TRANSACTIONS
02.01.26   REFUND OF CARD ANNUAL FEE 10.00
CR
--- Page Break ---
Statement of Account
TEST USER XXXX-XXXXXX-12345 02.01.2026
${table}
02.01.26 REVERSAL GST 0.90
CR
02.01.26 CASHBACK CREDIT 0.20
CR
Total of Other Account Transactions 11.10
CR
--- Page Break ---
02.01.26 NOT A TRANSACTION 25.00`

describe('AmexCreditPdfParser', () => {
  it('requires the Singapore Amex statement and transaction layout', () => {
    expect(parser.detect(statement)).toBe(true)
    expect(parser.detect(statement.replace('americanexpress.com/sg', 'Another bank'))).toBe(false)
    expect(parser.detect(header)).toBe(false)
  })

  it('recognizes split table headings on every page', () => {
    const text = statement.replaceAll(table, 'Details Foreign Spending\nAmount S$')
    expect(parser.detect(text)).toBe(true)
    expect(parser.parse(text)).toEqual(parser.parse(statement))
  })

  it.each(['XXXX-XXXXXX-99999 02.01.2026', 'XXXX-XXXXXX-12345 03.01.2026'])(
    'rejects a conflicting continuation header %s',
    (continuation) => {
      const text = statement.replace('TEST USER XXXX-XXXXXX-12345 02.01.2026', `TEST USER ${continuation}`)
      expect(() => parser.parse(text)).toThrow(/Inconsistent Amex membership number or statement date/)
    }
  )

  it('handles year rollover, multiple pages, payments, refunds and standalone credit markers', () => {
    expect(parser.parse(statement)).toEqual({
      source: 'amex',
      statementType: 'credit',
      accountNo: 'XXXXXXXXXX12345',
      transactions: [
        { date: '2025-12-04', description: 'PAYMENT BY TELEPHONE/INTERNET BANKING', transactionValue: 20 },
        { date: '2025-12-07', description: 'SAMPLE SHOP SINGAPORE', transactionValue: -1031 },
        { date: '2026-01-02', description: 'REFUND OF CARD ANNUAL FEE', transactionValue: 10 },
        { date: '2026-01-02', description: 'REVERSAL GST', transactionValue: 0.9 },
        { date: '2026-01-02', description: 'CASHBACK CREDIT', transactionValue: 0.2 },
      ],
    })
  })

  it('rejects a statement cut off after the first subtotal before other account transactions', () => {
    const truncated = statement.split('OTHER ACCOUNT TRANSACTIONS')[0]!
    expect(() => parser.parse(truncated)).toThrow(/do not match the statement summary/)
  })

  it('keeps payments when the new transactions subtotal is zero', () => {
    const text = `${header}
25.00 - 25.00 + 0.00 = 0.00 0.00
${table}
05.12.25 PAYMENT 25.00
CR
Total of New Transactions for TEST USER 0.00`
    expect(parser.parse(text).transactions).toEqual([
      { date: '2025-12-05', description: 'PAYMENT', transactionValue: 25 },
    ])
  })

  it('handles annual fees, GST and inline credits', () => {
    const text = `${header}
0.00 - 1.00 + 109.00 = 108.00 50.00
${table}
02.01.26 CARD ANNUAL FEE 100.00
02.01.26 GST 9.00
02.01.26 CASHBACK CREDIT 1.00 CR`
    expect(parser.parse(text).transactions.map((t) => t.transactionValue)).toEqual([-100, -9, 1])
  })

  it.each([
    ['0.00 - 10.00 + 0.00 = 10.00 CR', 'REFUND 10.00 CR', 10],
    ['10.00 CR - 0.00 + 12.50 = 2.50', 'SHOP 12.50', -12.5],
    ['1,000.00CR - 0.00 + 0.10 = 999.90CR', 'SHOP 0.10', -0.1],
    ['-10.00 - 0.00 + 2.00 = -8.00', 'SHOP 2.00', -2],
  ])('reconciles signed balances in %s', (summary, row, expected) => {
    const text = `${header}\n${summary} 0.00\n${table}\n02.01.26 ${row}`
    expect(parser.parse(text).transactions[0]?.transactionValue).toBe(expected)
  })

  it('rejects an incorrect credit sign even when the unsigned amounts reconcile', () => {
    expect(() => parser.parse(statement.replace('1,019.90', '1,019.90 CR'))).toThrow(/summary/)
  })

  it.each(['03.01.26', '01.02.26', '21.12.26'])('rejects %s after the statement date', (date) => {
    expect(() => parser.parse(statement.replace('07.12.25', date))).toThrow(/transaction date/)
  })

  it('rejects invalid statement dates', () => {
    expect(() => parser.parse(statement.replace('02.01.2026', '31.02.2026'))).toThrow(/statement date/)
  })

  it.each([
    statement.replaceAll('XXXX-XXXXXX-12345', 'missing'),
    statement.replace('07.12.25', '31.02.25'),
    statement.replace('07.12.25', '07.12.24'),
    statement.replace('0.90\nCR', '0.90'),
    statement.replace('1,019.90', '1,019.91'),
    statement.replace('31.10 +   1,031.00', '32.10 +   1,032.00'),
    statement.replace('SINGAPORE 1,031.00', 'SINGAPORE ???'),
    statement.replaceAll(table, 'missing'),
    statement.split('--- Page Break ---')[0]!,
  ])('rejects incomplete or inconsistent statements (case %#)', (text) => {
    expect(() => parser.parse(text)).toThrow(ParseError)
  })
})
