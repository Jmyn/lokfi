import type { EventReviewKind } from '../../db/portfolioHistory'
import type { EffectiveEvent } from './portfolioEvents'

/** Events with the same open questions, which one answer can settle together */
export interface QuestionGroup {
  key: string
  kinds: EventReviewKind[]
  source: string
  /** The broker's name for the entries, when Lokfi does not know what they are */
  rawType?: string
  /** Newest first */
  events: EffectiveEvent[]
}

export const rawTypeOf = (event: EffectiveEvent): string | undefined =>
  event.records.flatMap((entry) => (entry.recordTable === 'brokerageFundDetails' ? [entry.record.rawType] : []))[0]

/** Largest group first. Entries of an unknown type are grouped by the broker's own name for them. */
export function groupQuestions(events: EffectiveEvent[]): QuestionGroup[] {
  const groups = new Map<string, QuestionGroup>()
  for (const event of events) {
    if (!event.review?.length) continue
    const kinds = [...new Set(event.review.map(({ kind }) => kind))].sort()
    const rawType = event.type === 'UNKNOWN' ? rawTypeOf(event) : undefined
    const key = [event.source, event.type, rawType ?? '', ...kinds].join('|')
    const group = groups.get(key)
    if (group) group.events.push(event)
    else groups.set(key, { key, kinds, source: event.source, rawType, events: [event] })
  }
  return [...groups.values()].sort((a, b) => b.events.length - a.events.length)
}
