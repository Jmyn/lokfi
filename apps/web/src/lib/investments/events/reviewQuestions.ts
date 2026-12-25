import type { EntryRepeats, EventReviewKind } from '../../db/portfolioHistory'
import { valueOfFill } from './normalizeEvents'
import type { Correction, EffectiveEvent, EventRecord } from './portfolioEvents'

/** One line of what Lokfi found */
export interface Finding {
  label: string
  date?: string
  amount?: number
  currency: string
  /** The amount is calculated from price and units */
  isEstimate?: boolean
  record?: EventRecord
}

export interface Answer {
  label: string
  /** What changes if the user picks this */
  effect: string
  decision?: Correction['decision']
}

/** An open question in words that need no knowledge of how Lokfi matches records */
export interface Question {
  kind: EventReviewKind
  title: string
  explanation: string
  findings: Finding[]
  /** Cash of the trade that no entry explains. Negative if there is more cash than expected. */
  missing?: number
  answers: Answer[]
}

const NEARBY_DAYS = 5
const isNear = (a: string, b: string) =>
  Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) <= NEARBY_DAYS * 86_400_000
const isCash = (entry: EventRecord) => entry.recordTable === 'brokerageFundDetails'

const cashFinding = (entry: EventRecord): Finding[] =>
  entry.recordTable === 'brokerageFundDetails'
    ? [
        {
          label: 'Cash entry',
          date: entry.record.businessDate.slice(0, 10),
          amount: entry.record.amount,
          currency: entry.record.currency,
          record: entry,
        },
      ]
    : []

export const repeatCount = (event: EffectiveEvent) =>
  event.records.reduce((count, { record }) => count + (('repeatIds' in record && record.repeatIds?.length) || 0), 0)

const REPEAT_REASONS: Record<EntryRepeats['reason'], string> = {
  amount: 'the amount of the trade needs them',
  trades: 'your other trades show how your broker repeats entries',
  balance: 'only then do all entries add up to the cash your broker reports',
  user: 'you decided this',
  open: 'not settled yet',
}

/** How often a repeated entry counts, and why */
export const describeRepeats = ({ sent, counted, reason }: EntryRepeats) =>
  `Sent ${sent} times, ${counted === sent ? 'all counted' : `${counted} counted`}: ${REPEAT_REASONS[reason]}`

/** One answer settles all questions of an event, so the one that changes the most is asked first. */
const FIRST: EventReviewKind[] = ['possible_same_trade', 'repeated_entry', 'unclassified']
const rank = (kind: EventReviewKind) => (FIRST.includes(kind) ? FIRST.indexOf(kind) : FIRST.length)
const inOrder = (kinds: Iterable<EventReviewKind>) => [...kinds].sort((a, b) => rank(a) - rank(b))

/** `format` writes an amount in the event's currency */
export function questionsOf(
  event: EffectiveEvent,
  all: EffectiveEvent[],
  format: (amount: number | undefined) => string
): Question[] {
  return inOrder(new Set(event.review?.map(({ kind }) => kind))).map((kind) => ({
    kind,
    ...describe(kind, event, all, format),
  }))
}

function describe(
  kind: EventReviewKind,
  event: EffectiveEvent,
  all: EffectiveEvent[],
  format: (amount: number | undefined) => string
): Omit<Question, 'kind'> {
  const side = event.type === 'BUY' ? 'purchase' : event.type === 'SELL' ? 'sale' : 'trade'
  const amount = format(event.netAmount)

  switch (kind) {
    case 'possible_same_trade': {
      const fill = event.records.find((entry) => entry.recordTable === 'brokerageTransactions')
      const value = fill?.recordTable === 'brokerageTransactions' ? valueOfFill(fill.record) : undefined
      const sign = event.type === 'BUY' ? -1 : 1
      const fee = (fill?.recordTable === 'brokerageTransactions' && fill.record.commission) || 0
      const expected = value === undefined ? undefined : sign * value
      const found = event.candidates.flatMap(cashFinding)
      const counted = found.reduce((sum, finding) => sum + (finding.amount ?? 0), 0)
      const repeats = event.review?.find((review) => review.repeats)?.repeats
      const total = counted + (repeats?.amount ?? 0)
      const missing = expected === undefined ? undefined : sign * (expected - total)
      const one = found.length === 1
      return {
        title: `Is this the cash from this ${side}?`,
        explanation: `Your broker lists the trade and its cash separately. ${one ? 'This entry is' : 'These entries are'} for the same symbol at about the same time, but the amounts do not add up.${repeats ? ' With the identical entries your broker also sent, they do.' : ''}`,
        findings: [
          {
            label: 'The trade',
            date: event.occurredAt.slice(0, 10),
            amount: expected,
            currency: event.currency,
            isEstimate: true,
            record: fill,
          },
          ...found,
          ...(repeats ? [{ label: 'Identical entry', amount: repeats.amount, currency: event.currency }] : []),
        ],
        missing,
        answers: [
          {
            label: 'Yes, same trade',
            effect: `Counts one ${side} with ${format(total)}. ${repeats?.added ? `This adds ${format(repeats.added)} that is not counted yet.` : 'Your totals stay as they are now.'}`,
            decision: 'same_trade',
          },
          {
            label: 'No, separate',
            effect:
              expected === undefined
                ? `Keeps ${format(counted)} and lists the trade without an amount.`
                : `Keeps ${format(counted)} and also counts about ${format(expected - fee)} for this trade, unless another entry may fit it.`,
            decision: 'separate',
          },
        ],
      }
    }
    case 'no_fill': {
      const nearby = all.filter(
        (other) =>
          other.id !== event.id &&
          other.source === event.source &&
          other.symbol !== undefined &&
          other.symbol === event.symbol &&
          other.type === event.type &&
          other.quantity !== undefined &&
          isNear(other.occurredAt, event.occurredAt)
      )
      return {
        title: `Do you recognise this ${side}?`,
        explanation: `Your broker lists this cash but no trade for it, so Lokfi does not know how many units ${event.type === 'BUY' ? 'you bought' : 'you sold'}.${nearby.length > 0 ? ' Other trades of this symbol at that time are listed below.' : ''}`,
        findings: [
          ...event.records.flatMap(cashFinding),
          ...nearby.slice(0, 3).map(
            (other): Finding => ({
              label: 'Other trade',
              date: other.occurredAt.slice(0, 10),
              amount: other.netAmount,
              currency: other.currency,
              record: other.records.find((entry) => !isCash(entry)),
            })
          ),
        ],
        answers: [
          {
            label: 'Looks right',
            effect: `Keeps the ${amount} and stops asking. The units stay unknown. To add them, use Edit instead.`,
          },
        ],
      }
    }
    case 'no_cash_entry':
      return {
        title: 'Did this trade go through as shown?',
        explanation: `Your broker lists this trade but no cash for it. Lokfi calculated ${amount} from its price and fee.`,
        findings: [],
        answers: [
          {
            label: 'Looks right',
            effect: 'Keeps the calculated amount and stops asking. To correct it, use Edit instead.',
          },
        ],
      }
    case 'unpaired_conversion':
      return {
        title: 'Is this side of the currency exchange right?',
        explanation:
          'An exchange has two sides: the currency you paid and the one you received. Lokfi could not tell which other side belongs to this one. The entries of that day are listed below.',
        findings: [
          event,
          ...all.filter(
            (other) =>
              other.id !== event.id &&
              other.source === event.source &&
              other.type === 'CURRENCY_EXCHANGE' &&
              other.occurredAt.slice(0, 10) === event.occurredAt.slice(0, 10)
          ),
        ].flatMap(({ records }) => records.flatMap(cashFinding)),
        answers: [
          {
            label: 'Looks right',
            effect: 'Keeps this amount and stops asking. Every entry shown already counts in your cash.',
          },
        ],
      }
    case 'unclear_option':
      return {
        title: 'What happened to this option?',
        explanation:
          'Lokfi could not tell whether it expired, or which contract or share trade it belongs to if it was exercised or assigned.',
        findings: [],
        answers: [
          {
            label: 'Looks right',
            effect: 'Keeps the type, units and cash shown here and stops asking. To change the type, use Edit instead.',
          },
        ],
      }
    case 'repeated_entry': {
      const copies = repeatCount(event) + 1
      const single = event.records.flatMap((entry) =>
        entry.recordTable === 'brokerageFundDetails' && entry.record.repeatIds ? [entry.record.amount] : []
      )[0]
      return {
        title: `Did this happen once or ${copies} times?`,
        explanation: `Your broker sent this entry ${copies} times with the same details. Your cash balance does not show yet which is right, so Lokfi counts it once until you decide.`,
        findings: [],
        answers: [
          { label: 'Count once', effect: `Keeps ${format(single)} and ignores the copies.` },
          {
            label: `Count all ${copies}`,
            effect: `Counts ${copies} × ${format(single)}.`,
            decision: 'count_all',
          },
        ],
      }
    }
    case 'unclassified':
      return {
        title: 'What is this entry?',
        explanation:
          'Lokfi does not know the name your broker uses for it. Its cash already counts. Choose Edit to set what it is, such as a fee or a transfer.',
        findings: [],
        answers: [],
      }
  }
}

/** One answer for a whole group. Missing where the events differ too much to be answered together. */
export function groupQuestionOf(kinds: EventReviewKind[]): { title: string; explanation: string; answers: Answer[] } {
  const looksRight = (effect: string): Answer[] => [{ label: 'All look right', effect }]
  if (kinds.includes('possible_same_trade'))
    return {
      title: 'Do these trades and cash entries belong together?',
      explanation:
        'Your broker lists each trade and its cash separately, and these amounts do not add up. The amounts differ from trade to trade, so please answer them one by one.',
      answers: [],
    }
  if (kinds.includes('repeated_entry'))
    return {
      title: 'Did these happen once or several times?',
      explanation: 'Your broker sent each of these entries more than once with the same details.',
      answers: [
        { label: 'Count each once', effect: 'Ignores the copies. Your totals stay as they are now.' },
        { label: 'Count every entry', effect: 'Adds the copies to your totals.', decision: 'count_all' },
      ],
    }
  if (kinds.includes('unclassified'))
    return {
      title: 'What are these entries?',
      explanation: 'Lokfi does not know the name your broker uses for them. Their cash already counts.',
      answers: [],
    }
  if (kinds.includes('no_fill'))
    return {
      title: 'Do you recognise these?',
      explanation: 'Your broker lists the cash but no trade for it, so Lokfi does not know the number of units.',
      answers: looksRight('Keeps the cash as it is now and stops asking. The units stay unknown.'),
    }
  if (kinds.includes('no_cash_entry'))
    return {
      title: 'Did these trades go through as shown?',
      explanation: 'Your broker lists these trades but no cash for them. Lokfi calculated it from price and fee.',
      answers: looksRight('Keeps the calculated amounts and stops asking.'),
    }
  if (kinds.includes('unpaired_conversion'))
    return {
      title: 'Are these currency exchanges right?',
      explanation:
        'An exchange has two sides: the currency you paid and the one you received. Lokfi could not tell which sides belong together.',
      answers: looksRight('Keeps these amounts and stops asking. Every entry shown already counts in your cash.'),
    }
  return {
    title: 'What happened to these options?',
    explanation:
      'Lokfi could not tell whether they expired, or which contract or share trade they belong to if they were exercised or assigned.',
    answers: looksRight('Keeps the type, units and cash shown here and stops asking.'),
  }
}
