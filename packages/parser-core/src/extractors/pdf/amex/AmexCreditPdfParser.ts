import { type CreditStatement, ParseError, type StatementParser, type Transaction } from '../../../types'

const SOURCE = 'amex'
const TABLE_HEADING = 'Details Foreign Spending Amount S$'
const TABLE = /^Details\s+Foreign\s+Spending\s+Amount\s+S\$\s*$/gim
const MEMBERSHIP = /\b(XXXX-XXXXXX-\d{5}) (\d{2})\.(\d{2})\.(\d{4})$/gim
const SUMMARY = /^(-?[\d,]+\.\d{2}(?: ?CR)?) - ([\d,]+\.\d{2}) \+ ([\d,]+\.\d{2}) = (-?[\d,]+\.\d{2}(?: ?CR)?)(?: |$)/im
const ROW = /^(\d{2})\.(\d{2})\.(\d{2}) (.+?) (\d+(?:,\d{3})*\.\d{2})(?: (CR))?$/i

function cents(value: string): number {
  return Number(value.replace(/[,.]/g, ''))
}

function balanceCents(value: string): number {
  if (!/CR$/i.test(value)) return cents(value)
  if (value.startsWith('-')) throw new ParseError('Ambiguous Amex balance sign', SOURCE)
  return -cents(value.slice(0, -2).trim())
}

function checkedDate(year: number, month: number, day: number, field: 'statement' | 'transaction'): Date {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
    throw new ParseError('Invalid Amex ' + field + ' date', SOURCE)
  }
  return date
}

export class AmexCreditPdfParser implements StatementParser {
  readonly label = 'Amex Credit PDF'
  readonly format = 'pdf'

  detect(text: string): boolean {
    return (
      /americanexpress\.com\/sg|American\s+Express\s+Intl\s+Inc/i.test(text) &&
      /Statement\s+of\s+Account/i.test(text) &&
      /Membership\s+Number/i.test(text) &&
      text.search(TABLE) !== -1
    )
  }

  parse(rawText: string): CreditStatement {
    if (!this.detect(rawText)) throw new ParseError('Not an Amex Singapore credit statement', SOURCE)
    const lines = rawText
      .replace(TABLE, TABLE_HEADING)
      .split('\n')
      .map((line) => line.trim().replace(/\s+/g, ' '))
      .filter(Boolean)
    const text = lines.join('\n')

    const [membership, ...continuations] = text.matchAll(MEMBERSHIP)
    if (!membership) throw new ParseError('Could not read the Amex membership number and date', SOURCE)
    if (continuations.some((match) => match[0].toUpperCase() !== membership[0].toUpperCase())) {
      throw new ParseError('Inconsistent Amex membership number or statement date', SOURCE)
    }
    const accountNo = membership[1]!.replaceAll('-', '')
    const statementYear = Number(membership[4])
    const statementDate = checkedDate(statementYear, Number(membership[3]), Number(membership[2]), 'statement')
    const summary = text.match(SUMMARY)
    if (!summary) throw new ParseError('Could not read the Amex balance summary', SOURCE)
    const opening = balanceCents(summary[1]!)
    const credits = cents(summary[2]!)
    const debits = cents(summary[3]!)
    const closing = balanceCents(summary[4]!)

    const transactions: Transaction[] = []
    let creditTotal = 0
    let debitTotal = 0
    let inTable = false
    for (const [index, line] of lines.entries()) {
      if (line === TABLE_HEADING) {
        inTable = true
        continue
      }
      if (
        /^(?:--- Page Break ---|American Express International,|INFORMATION ABOUT THE AMERICAN EXPRESS CARD|Card Member Offers)/i.test(
          line
        )
      ) {
        inTable = false
      }
      if (!inTable || !/^\d{2}\.\d{2}\./.test(line)) continue
      const row = line.match(ROW)
      if (!row) throw new ParseError('Could not read an Amex transaction', SOURCE)

      const [, day, month, shortYear, description, amount, inlineCredit] = row
      const year = statementYear % 100 === Number(shortYear) ? statementYear : statementYear - 1
      const date = checkedDate(year, Number(month), Number(day), 'transaction')
      if (year % 100 !== Number(shortYear) || date > statementDate) {
        throw new ParseError('Invalid Amex transaction date', SOURCE)
      }

      // CR can follow both a transaction and a subtotal. Only inspect the next line of a dated row.
      const credit = inlineCredit || lines[index + 1]?.toUpperCase() === 'CR'
      const value = cents(amount!)
      if (credit) creditTotal += value
      else debitTotal += value
      transactions.push({
        date: date.toISOString().slice(0, 10),
        description: description!,
        transactionValue: (credit ? value : -value) / 100,
      })
    }

    if (!transactions.length) throw new ParseError('No transactions found in Amex statement', SOURCE)
    if (creditTotal !== credits || debitTotal !== debits || opening - creditTotal + debitTotal !== closing) {
      throw new ParseError('Amex transactions do not match the statement summary', SOURCE)
    }
    return { source: SOURCE, statementType: 'credit', accountNo, transactions }
  }
}
