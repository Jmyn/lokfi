import { parseAmount } from '../../../parsers/generic/csvUtils'
import { type CreditStatement, ParseError, type StatementParser, type Transaction } from '../../../types'
import { normalizeOcrText } from '../ocrNormalizer'

const SOURCE = 'ocbc-credit'
const TABLE = /^TRANSACTION[ \t]+DATE[ \t]+DESCRIPTION[ \t]+AMOUNT[ \t]+\(SGD\)$/im
const CARD_NUMBER = /(?:\d{4}|\*{4})(?:[ -](?:\d{4}|\*{4})){2}[ -]\d{4}$/
const DATE = /^(\d{1,2})\/(\d{2})\b/
const AMOUNT = /(?:^| )((?:S?\$|SGD)?\s*\d+(?:,\d{3})*\.\d{2}|\(\s*\d+(?:,\d{3})*\.\d{2}\s*\))$/i

function readAmount(line: string) {
  const match = line.match(AMOUNT)
  const value = match && parseAmount(match[1]!)
  if (!match || value === null) throw new ParseError('Could not read an OCBC amount', SOURCE)
  return { cents: Math.round(value * 100), prefix: line.slice(0, match.index).trim() }
}

function checkedDate(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) {
    throw new ParseError('Invalid date in OCBC statement', SOURCE)
  }
  return date.toISOString().slice(0, 10)
}

export class OcbcCreditPdfParser implements StatementParser {
  readonly label = 'OCBC Credit PDF'
  readonly format = 'pdf'

  detect(text: string): boolean {
    return /^OCBC\b/im.test(text) && TABLE.test(text)
  }

  parse(rawText: string): CreditStatement {
    const text = normalizeOcrText(rawText)
    if (!this.detect(text)) throw new ParseError('Not an OCBC Credit Card statement', SOURCE)

    const header = text.slice(0, text.search(TABLE))
    const statementDate = header.match(/\b(\d{2})-(\d{2})-(\d{4})\b/)
    if (!statementDate) throw new ParseError('Could not read the OCBC statement date', SOURCE)
    const statementYear = Number(statementDate[3])
    const statementMonth = Number(statementDate[2])
    checkedDate(statementYear, statementMonth, Number(statementDate[1]))

    const transactions: Transaction[] = []
    let accountNo = ''
    let currentCard = ''
    let inTable = false
    let openingCents: number | undefined
    let dueCents: number | undefined
    let movementCents = 0

    for (const line of text.split('\n')) {
      if (TABLE.test(line)) {
        inTable = true
        continue
      }
      if (line === '--- Page Break ---') inTable = false
      if (!inTable) continue
      if (/^TOTAL AMOUNT DUE\b/i.test(line)) {
        dueCents = readAmount(line).cents
        break
      }
      // A card section can span pages, but ends at its subtotal or total.
      if (/^(?:SUB)?TOTAL\b/i.test(line)) {
        currentCard = ''
        continue
      }
      // Consolidated statements include one opening balance per primary card.
      if (/^LAST MONTH['’]S BALANCE\b/i.test(line)) {
        openingCents = (openingCents ?? 0) + readAmount(line).cents
        continue
      }
      const date = line.match(DATE)
      if (!date) {
        const card = line.match(CARD_NUMBER)
        if (card) {
          currentCard = card[0].replace(/[ -]/g, '')
          accountNo ||= currentCard
        }
        continue
      }
      if (!currentCard) throw new ParseError('Could not read the OCBC card number', SOURCE)

      const month = Number(date[2])
      const year = month > statementMonth ? statementYear - 1 : statementYear
      const { cents, prefix } = readAmount(line.slice(date[0].length).trim())
      // Instalments show the original purchase price and plan reference before the billed amount.
      const description = prefix.replace(/\s+S?\$?[\d,]+\.\d{2} \d{3}\/\d{3}$/, '')
      if (!description) throw new ParseError('Missing OCBC transaction description', SOURCE)

      // OCBC lists purchases as charges and parenthesized payments as reductions in debt.
      movementCents += cents
      transactions.push({
        date: checkedDate(year, month, Number(date[1])),
        description,
        transactionValue: cents === 0 ? 0 : -cents / 100,
        accountNo: currentCard,
      })
    }

    if (!transactions.length) throw new ParseError('No transactions found in OCBC statement', SOURCE)
    // A complete card TOTAL can still precede an entire missing card section.
    if (openingCents === undefined || dueCents === undefined) {
      throw new ParseError('Missing opening balance or total amount due in OCBC statement', SOURCE)
    }
    if (openingCents + movementCents !== dueCents) {
      throw new ParseError('OCBC transactions do not match the total amount due', SOURCE)
    }
    return { source: SOURCE, statementType: 'credit', accountNo, transactions }
  }
}
