import { describe, expect, it } from 'vitest'
import { ParseError } from '../../../types'
import { UobCreditPdfParser } from './UobCreditPdfParser'

const parser = new UobCreditPdfParser()
const end = '---------------- End of Transaction Details ----------------'
const header = `Statement Summary
Statement Date   12 JUN 2026
Credit Card(s) Statement
UOB PRVI MILES VISA CARD
0000-0000-0000-1111 TEST USER
Post Trans Description of Transaction   Transaction Amount
Date Date SGD`

const june = `${header}
PREVIOUS BALANCE   25.00
15 MAY   15 MAY   CCRD-Credit Card Payment   25.00 CR
04 JUN   30 MAY   TRANSIT 123 SINGAPORE 2.50
Ref No. : 12345
--- Page Break ---
Page 2 of 6
UOB PRVI MILES VISA CARD
0000-0000-0000-1111 TEST USER (CONTINUED)
Post Trans Description of Transaction   Transaction Amount
Date Date SGD
08 JUN   03 JUN   CAFE 5.50
SUB TOTAL   8.00
TOTAL BALANCE FOR UOB PRVI MILES VISA CARD
8.00
PREFERRED VISA
0000-0000-0000-2222 TEST USER
Post Trans Description of Transaction   Transaction Amount
Date Date SGD
PREVIOUS BALANCE   10.00
15 MAY   15 MAY   CCRD-Credit Card Payment   10.00 CR
SUB TOTAL   0.00
${end}
15 MAY   15 MAY   NOT A TRANSACTION 9.99`

const july = `${header.replace('JUN', 'JUL')}
PREVIOUS BALANCE   0.00
09 JUL   05 JUL   SHOP SINGAPORE 1,234.56
10 JUL   06 JUL   SHOP REFUND 12.34 CR
SUB TOTAL   1,222.22
${end}`

describe('UobCreditPdfParser', () => {
  it('requires UOB, a credit statement and the transaction table', () => {
    expect(parser.detect(june)).toBe(true)
    expect(parser.detect(header.replace('UOB', 'OTHER'))).toBe(false)
    expect(parser.detect(header.replace('Credit Card(s)', 'Savings'))).toBe(false)
    expect(parser.detect('UOB Credit Card(s) Statement')).toBe(false)
  })

  it('uses transaction dates and tracks the card across pages and payment-only sections', () => {
    const accountNo = '0000000000001111'
    expect(parser.parse(june)).toEqual({
      source: 'uob',
      statementType: 'credit',
      accountNo,
      transactions: [
        { accountNo, date: '2026-05-15', description: 'CCRD-Credit Card Payment', transactionValue: 25 },
        { accountNo, date: '2026-05-30', description: 'TRANSIT 123 SINGAPORE', transactionValue: -2.5 },
        { accountNo, date: '2026-06-03', description: 'CAFE', transactionValue: -5.5 },
        {
          accountNo: '0000000000002222',
          date: '2026-05-15',
          description: 'CCRD-Credit Card Payment',
          transactionValue: 10,
        },
      ],
    })
  })

  it('handles thousands separators and refunds', () => {
    expect(parser.parse(july).transactions.map((txn) => txn.transactionValue)).toEqual([-1234.56, 12.34])
  })

  it('uses the previous year for a December purchase posted in January', () => {
    const january = header.replace('JUN', 'JAN')
    const text = `${january}\nPREVIOUS BALANCE 0.00\n02 JAN 31 DEC CAFE 5.00\nSUB TOTAL 5.00\n${end}`
    expect(parser.parse(text).transactions[0]?.date).toBe('2025-12-31')
  })

  it('detects and parses the same layout with inconsistent column spacing', () => {
    const spaced = june.replaceAll('Description of Transaction', 'Description   of\tTransaction')
    expect(parser.detect(spaced)).toBe(true)
    expect(parser.parse(spaced)).toEqual(parser.parse(june))
  })

  it('accepts single-digit statement, posting and transaction days', () => {
    const short = july.replace('12 JUL', '9 JUL').replace('09 JUL   05 JUL', '9 JUL 5 JUL')
    expect(parser.parse(short)).toEqual(parser.parse(july))
  })

  it('reconciles opening and closing credit balances in cents', () => {
    const text = `${header}\nPREVIOUS BALANCE 0.30 CR\n1 JUN 1 JUN SHOP 0.10\nSUB TOTAL 0.20 CR\n${end}`
    expect(parser.parse(text).transactions[0]?.transactionValue).toBe(-0.1)
  })

  it('rejects a damaged continuation header instead of skipping the page', () => {
    const damaged = june.replace('(CONTINUED)\nPost Trans', '(CONTINUED)\nPostTrans')
    expect(() => parser.parse(damaged)).toThrow(/continuation header/)
  })

  it('rejects truncation after the first reconciled subtotal even when the missing card owes zero', () => {
    const truncated = june.split('\nTOTAL BALANCE FOR')[0]!
    expect(() => parser.parse(truncated)).toThrow(/end of UOB transaction details/i)
  })

  it('requires every summary card but allows additional zero-balance cards', () => {
    const summary = `Summary
Card Type Card Number Name on Card Amount Due Minimum
UOB VISA 0000-0000-0000-1111 TEST USER 8.00 8.00`
    const withSummary = june.replace('Credit Card(s) Statement', `Credit Card(s) Statement\n${summary}`)
    expect(parser.parse(withSummary)).toEqual(parser.parse(june))
    const missing = withSummary.replace(summary, `${summary}\nVISA 0000-0000-0000-3333 TEST USER 5.00 5.00`)
    expect(() => parser.parse(missing)).toThrow(/missing UOB card section/i)
  })

  it.each([
    june.replace('08 JUN   03 JUN   CAFE 5.50', ''),
    june.replace('8.00', '8.01'),
    june.replace('SUB TOTAL   0.00', 'SUB TOTAL   0.01'),
  ])('rejects a mismatch on either card (case %#)', (text) => {
    expect(() => parser.parse(text)).toThrow(/subtotal/)
  })

  it.each([
    june.replace('PREVIOUS BALANCE   25.00', ''),
    june.replace('SUB TOTAL   8.00', ''),
    june.replace('SUB TOTAL   0.00', ''),
  ])('rejects incomplete card sections (case %#)', (text) => {
    expect(() => parser.parse(text)).toThrow(ParseError)
  })

  it.each([
    header,
    june.replace('12 JUN 2026', 'unknown'),
    june.replace('0000-0000-0000-2222', 'unknown'),
    june.replace('30 MAY', '31 APR'),
    june.replace('2.50', 'unknown'),
  ])('rejects incomplete or invalid data (case %#)', (text) => {
    expect(() => parser.parse(text)).toThrow(ParseError)
  })
})
