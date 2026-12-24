import { MONTH_ABBR } from '../../../parsers/generic/csvUtils'
import { type CreditStatement, ParseError, type StatementParser, type Transaction } from '../../../types'
import { normalizeOcrText } from '../ocrNormalizer'

const SOURCE = 'uob'
const TABLE_HEADER = /^Post Trans Description of Transaction Transaction Amount$/im
const DETAILS_END = /^-* *End of Transaction Details *-*$/i
const CARD = /^((?:[\dX*]{4}[- ]){3}\d{4})\b/i
const BALANCE = /^(PREVIOUS BALANCE|SUB TOTAL) (\d+(?:,\d{3})*\.\d{2})(?: (CR))?$/i
// UOB prints posting date first, then the purchase date, both without a year.
const ROW = /^\d{1,2} [a-z]{3} (\d{1,2}) ([a-z]{3}) (.+?) (\d+(?:,\d{3})*\.\d{2})(?: (CR))?$/i

function normalize(text: string): string {
  return normalizeOcrText(text.replace(/[^\S\n]/g, ' '))
}

// Both amount patterns require exactly two decimal places. Credits reduce the balance due.
function balanceCents(amount: string, credit?: string): number {
  const cents = Number(amount.replace(/[,.]/g, ''))
  return credit && cents ? -cents : cents
}

export class UobCreditPdfParser implements StatementParser {
  readonly label = 'UOB Credit PDF'
  readonly format = 'pdf'

  detect(rawText: string): boolean {
    return this.matchesLayout(normalize(rawText))
  }

  private matchesLayout(text: string): boolean {
    return (
      /\b(?:UOB|United Overseas Bank|uobgroup\.com)\b/i.test(text) &&
      /^Credit Card\(s\) Statement\s*$/im.test(text) &&
      TABLE_HEADER.test(text)
    )
  }

  parse(rawText: string): CreditStatement {
    const text = normalize(rawText)
    if (!this.matchesLayout(text)) throw new ParseError('Not a UOB credit card statement', SOURCE)

    const statementDate = text.match(/^Statement Date \d{1,2} ([a-z]{3}) (\d{4})$/im)
    const statementMonth = Number(MONTH_ABBR[statementDate?.[1]?.toLowerCase() ?? ''])
    if (!statementDate || !statementMonth) throw new ParseError('Could not read the UOB statement date', SOURCE)
    const statementYear = Number(statementDate[2])

    // The summary may omit zero-balance cards. Require the listed cards, not an exact count.
    const summary = text.slice(0, text.search(TABLE_HEADER))
    const pendingCards = new Set(
      Array.from(summary.matchAll(/(?:[\dX*]{4}[- ]){3}\d{4}\b/gi), (match) => match[0].replace(/[- ]/g, ''))
    )
    let detailsComplete = false
    let accountNo: string | undefined
    let section: { card: string; due?: number } | undefined
    let inTable = false
    const transactions: Transaction[] = []
    const lines = text.split('\n').filter(Boolean)
    for (const [index, line] of lines.entries()) {
      if (DETAILS_END.test(line)) {
        detailsComplete = true
        break
      }
      // Each table, including continued pages, repeats its card immediately above the heading.
      if (TABLE_HEADER.test(line)) {
        const currentCard = lines[index - 1]?.match(CARD)?.[1]?.replace(/[- ]/g, '')
        if (!currentCard) throw new ParseError('Could not read the UOB card number', SOURCE)
        if (section && section.card !== currentCard) throw new ParseError('Missing UOB card subtotal', SOURCE)
        section ??= { card: currentCard }
        inTable = true
        accountNo ??= currentCard
        continue
      }
      if (line === '--- Page Break ---') inTable = false
      const balance = line.match(BALANCE)
      if (balance) {
        if (!section || !inTable) throw new ParseError('Missing UOB transaction table header', SOURCE)
        const cents = balanceCents(balance[2]!, balance[3])
        if (balance[1]!.toUpperCase() === 'PREVIOUS BALANCE') {
          if (section.due !== undefined) throw new ParseError('Duplicate UOB previous balance', SOURCE)
          section.due = cents
        } else {
          if (section.due !== cents) throw new ParseError('UOB transactions do not match the card subtotal', SOURCE)
          pendingCards.delete(section.card)
          section = undefined
          inTable = false
        }
        continue
      }
      if (!section || !/^\d{1,2} [a-z]{3} /i.test(line)) continue
      if (!inTable) throw new ParseError('Missing UOB continuation header', SOURCE)
      if (section.due === undefined) throw new ParseError('Missing UOB previous balance', SOURCE)

      const row = line.match(ROW)
      if (!row) throw new ParseError('Could not read a UOB transaction', SOURCE)
      const month = MONTH_ABBR[row[2]!.toLowerCase()]
      const year = Number(month) > statementMonth ? statementYear - 1 : statementYear
      const day = Number(row[1])
      if (!month || new Date(Date.UTC(year, Number(month) - 1, day)).getUTCDate() !== day) {
        throw new ParseError('Invalid UOB transaction date', SOURCE)
      }
      const cents = balanceCents(row[4]!, row[5])
      section.due += cents
      transactions.push({
        accountNo: section.card,
        date: `${year}-${month}-${row[1]!.padStart(2, '0')}`,
        description: row[3]!,
        transactionValue: cents === 0 ? 0 : -cents / 100,
      })
    }

    if (section) throw new ParseError('Missing UOB card subtotal', SOURCE)
    if (!detailsComplete) throw new ParseError('Missing end of UOB transaction details', SOURCE)
    if (pendingCards.size) throw new ParseError('Missing UOB card section listed in the summary', SOURCE)
    if (!accountNo || !transactions.length) throw new ParseError('No transactions found in UOB statement', SOURCE)
    return { source: SOURCE, statementType: 'credit', accountNo, transactions }
  }
}
