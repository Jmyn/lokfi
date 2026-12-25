import { describe, expect, it } from 'vitest'
import { ParseError } from '../../../types'
import { OcbcDebitPdfParser } from './OcbcDebitPdfParser'

const header = `OCBC Bank
360 ACCOUNT 1 JAN 2026 TO 31 JAN 2026
Account No. 123456789012
Transaction Value
Date  Date Description Cheque Withdrawal Deposit Balance`

const sample = `${header}
BALANCE B/F 1,200.10
31 DEC 02 JAN FAST PAYMENT 200.11 999.99
EXAMPLE SHOP
RNB00 Oversea-Chinese Banking Corporation Limited Co. Reg. No.
Deposit Insurance Scheme
--- Page Break ---
OCBC Bank
TRANSACTION CODE DESCRIPTION
--- Page Break ---
${header}
01 FEB 31 JAN INTEREST CREDIT 0.02 1,000.01
BALANCE C/F 1,000.01
--- Page Break ---
${header}
Total Withdrawals/Deposits 200.11 0.02
Total Interest Paid This Year 0.02`

describe('OcbcDebitPdfParser', () => {
  const parser = new OcbcDebitPdfParser()

  it('recognizes the 360 table and excludes credit statements and other banks', () => {
    expect(parser.detect(sample)).toBe(true)
    expect(parser.detect(sample.replaceAll('OCBC', 'OTHER'))).toBe(false)
    expect(parser.detect('OCBC Bank\nTRANSACTION DATE DESCRIPTION AMOUNT (SGD)')).toBe(false)
  })

  it('recovers signs from running balances and keeps descriptions within table boundaries', () => {
    expect(parser.parse(sample)).toEqual({
      source: 'ocbc-debit',
      statementType: 'debit',
      accountNo: '123456789012',
      transactions: [
        { date: '2025-12-31', description: 'FAST PAYMENT EXAMPLE SHOP', transactionValue: -200.11, balance: 999.99 },
        { date: '2026-02-01', description: 'INTEREST CREDIT', transactionValue: 0.02, balance: 1000.01 },
      ],
    })
  })

  it('rolls January transactions on a December statement into the next year', () => {
    const december = sample.replaceAll('JAN', 'DEC').replace('01 FEB', '01 JAN')
    expect(parser.parse(december).transactions[1]?.date).toBe('2027-01-01')
  })

  it('assigns a delayed November transaction posted in January to the previous year', () => {
    const delayed = sample.replace('31 DEC 02 JAN', '30 NOV 02 JAN')
    expect(parser.parse(delayed).transactions[0]?.date).toBe('2025-11-30')
  })

  it('preserves Chinese numerals and punctuation in multiline descriptions', () => {
    const merchant = sample.replace('FAST PAYMENT', '一品  茶').replace('EXAMPLE SHOP', '二楼–三店')
    expect(parser.parse(merchant).transactions[0]?.description).toBe('一品 茶 二楼–三店')
  })

  it.each([
    ['31 DEC', '29 FEB'],
    ['1,200.10', '12,00.10'],
    ['BALANCE B/F 1,200.10', ''],
    ['02 JAN', '30 FEB'],
    ['02 JAN', '02 MAR'],
    ['200.11 999.99', '200.10 999.99'],
    ['200.11 999.99', '999.99'],
    ['BALANCE C/F 1,000.01', 'BALANCE C/F 1,000.02'],
    ['200.11 0.02', '200.12 0.03'],
    ['Total Withdrawals/Deposits 200.11 0.02', ''],
    ['123456789012', '987654321012'],
  ])('rejects corrupt or incomplete statements when changing %s to %s', (original, replacement) => {
    expect(() => parser.parse(sample.replace(original, replacement))).toThrow(ParseError)
  })
})
