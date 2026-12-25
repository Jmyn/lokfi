import { type DebitStatement, ParseError, type StatementParser, type Transaction } from '../../../types'

const SOURCE = 'ocbc-debit'
const TABLE = /^Date[ \t]+Date[ \t]+Description[ \t]+Cheque[ \t]+Withdrawal[ \t]+Deposit[ \t]+Balance$/im
const PERIOD = /^360 ACCOUNT (\d{1,2}) ([A-Z]{3}) (\d{4}) TO (\d{1,2}) ([A-Z]{3}) (\d{4})$/im
const ACCOUNT = /^Account No\. (\d+)$/im
const ROW = /^(\d{1,2}) ([A-Z]{3}) (\d{1,2}) ([A-Z]{3}) (.+) ([\d,]+\.\d{2}) ([\d,]+\.\d{2})$/i
const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ')

function cents(value: string): number {
  const amount = Number(value.replace(/[,.]/g, ''))
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/.test(value) || !Number.isSafeInteger(amount)) {
    throw new ParseError('Invalid OCBC amount', SOURCE)
  }
  return amount
}

function statementDate(day: string, month: string, year: number): string {
  const index = MONTHS.indexOf(month.toUpperCase())
  const date = new Date(Date.UTC(year, index, Number(day)))
  if (index < 0 || date.getUTCMonth() !== index) throw new ParseError('Invalid OCBC transaction date', SOURCE)
  return date.toISOString().slice(0, 10)
}

function transactionDate(day: string, month: string, valueDate: string): string {
  const reference = new Date(valueDate)
  const year = reference.getUTCFullYear()
  const index = MONTHS.indexOf(month.toUpperCase())
  const distance = (candidate: number) => Math.abs(Date.UTC(candidate, index, Number(day)) - reference.getTime())
  const nearest = [year - 1, year + 1].reduce(
    (best, candidate) => (distance(candidate) < distance(best) ? candidate : best),
    year
  )
  return statementDate(day, month, nearest)
}

export class OcbcDebitPdfParser implements StatementParser {
  readonly label = 'OCBC Debit PDF'
  readonly format = 'pdf'

  detect(text: string): boolean {
    return /^OCBC\b/im.test(text) && /^360[ \t]+ACCOUNT\b/im.test(text) && TABLE.test(text)
  }

  parse(rawText: string): DebitStatement {
    // Preserve merchant names verbatim apart from whitespace. OCR substitutions can alter Chinese numerals.
    const text = rawText
      .split('\n')
      .map((line) => line.trim().replace(/\s+/g, ' '))
      .join('\n')
    if (!this.detect(text)) throw new ParseError('Not an OCBC 360 account statement', SOURCE)

    const period = text.match(PERIOD)
    const accountNo = text.match(ACCOUNT)?.[1]
    if (!period || !accountNo) throw new ParseError('Missing OCBC statement period or account number', SOURCE)
    const start = statementDate(period[1]!, period[2]!, Number(period[3]))
    const end = statementDate(period[4]!, period[5]!, Number(period[6]))

    const transactions: Transaction[] = []
    let balance: number | undefined
    let withdrawals = 0
    let deposits = 0
    let closed = false
    let verified = false

    for (const page of text.split('--- Page Break ---')) {
      const header = page.match(TABLE)
      if (!header) continue
      if (page.match(PERIOD)?.[0] !== period[0] || page.match(ACCOUNT)?.[1] !== accountNo) {
        throw new ParseError('Inconsistent OCBC statement headers', SOURCE)
      }

      for (const line of page.slice(header.index! + header[0].length).split('\n')) {
        if (!line) continue
        if (/Oversea-Chinese Banking Corporation Limited|^Deposit Insurance Scheme/i.test(line)) break

        const opening = line.match(/^BALANCE B\/F ([\d,]+\.\d{2})$/i)
        if (opening) {
          if (balance !== undefined) throw new ParseError('Duplicate OCBC opening balance', SOURCE)
          balance = cents(opening[1]!)
          continue
        }
        const closing = line.match(/^BALANCE C\/F ([\d,]+\.\d{2})$/i)
        if (closing) {
          if (balance !== cents(closing[1]!)) throw new ParseError('OCBC closing balance mismatch', SOURCE)
          closed = true
          continue
        }
        // The totals can be on the next statement page after the closing balance.
        const totals = line.match(/^Total Withdrawals\/Deposits ([\d,]+\.\d{2}) ([\d,]+\.\d{2})$/i)
        if (totals) {
          if (!closed || withdrawals !== cents(totals[1]!) || deposits !== cents(totals[2]!)) {
            throw new ParseError('OCBC withdrawal or deposit totals mismatch', SOURCE)
          }
          verified = true
          break
        }

        const row = line.match(ROW)
        if (!row) {
          if (/^\d{1,2} [A-Z]{3} \d{1,2} [A-Z]{3}\b/i.test(line)) {
            throw new ParseError('Invalid OCBC transaction row', SOURCE)
          }
          const previous = transactions.at(-1)
          if (previous && !closed) previous.description += ' ' + line
          continue
        }
        if (balance === undefined || closed)
          throw new ParseError('Unexpected OCBC transaction outside balances', SOURCE)

        // The value date belongs to the statement period. Posting delays can span several months.
        const [, day, month, valueDay, valueMonth, description, amount, running] = row
        const year = Number(valueMonth!.toUpperCase() === period[2]!.toUpperCase() ? period[3] : period[6])
        const valueDate = statementDate(valueDay!, valueMonth!, year)
        if (valueDate < start || valueDate > end)
          throw new ParseError('OCBC value date outside statement period', SOURCE)
        const date = transactionDate(day!, month!, valueDate)

        // PDF text loses the empty withdrawal/deposit column. Recover the sign from the balance change.
        const next = cents(running!)
        const change = next - balance
        if (Math.abs(change) !== cents(amount!)) throw new ParseError('OCBC running balance mismatch', SOURCE)
        if (change < 0) withdrawals -= change
        else deposits += change
        transactions.push({ date, description: description!, transactionValue: change / 100, balance: next / 100 })
        balance = next
      }
    }

    if (!verified || !transactions.length) throw new ParseError('Incomplete OCBC 360 statement', SOURCE)
    return { source: SOURCE, statementType: 'debit', accountNo, transactions }
  }
}
