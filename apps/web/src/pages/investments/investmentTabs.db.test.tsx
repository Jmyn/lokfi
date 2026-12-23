import 'fake-indexeddb/auto'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchUnifiedRows } from '../../lib/brokerage/unifiedTransactions'
import { db } from '../../lib/db/db'
import { createPortfolioExport } from '../../lib/investments/exportPortfolio'
import { loadSyntheticProfile } from '../../test/syntheticProfile'
import { defaultFilters } from '../transactions/filterTypes'
import { ClosedPositionsTab } from './ClosedPositionsTab'
import { DividendsTab } from './DividendsTab'
import { HoldingsTab } from './HoldingsTab'

/**
 * Saved output of today's investment screens and text export for one synthetic
 * portfolio. A changed snapshot means the user sees different numbers.
 */

// The tabs print dates in the local time zone.
process.env.TZ = 'Asia/Singapore'

const tabProps = {
  preferredCurrency: 'Original' as const,
  fxRates: { USD: 1, SGD: 1.3 },
  fxLastUpdated: '2026-06-30',
  fxError: null,
}

// The dividends chart measures its container, which jsdom does not support.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-30T12:00:00.000Z') })
  await db.delete()
  await db.open()
  await loadSyntheticProfile(db)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** Table rows and headline figures, read once every live query has settled */
async function visibleText(tab: ReactElement) {
  const { container } = render(tab)
  let previous = ''
  await waitFor(
    () => {
      const current = container.textContent ?? ''
      const settled = current !== '' && current === previous
      previous = current
      expect(settled).toBe(true)
    },
    { interval: 150, timeout: 5000 }
  )
  const rows = [...container.querySelectorAll('tr')].map((row) =>
    [...row.children].map((cell) => cell.textContent?.trim()).join(' | ')
  )
  const figures = [...container.querySelectorAll('p')].map((p) => p.textContent?.trim())
  return { rows, figures }
}

describe('saved investment output', () => {
  it('holdings', async () => {
    expect(await visibleText(<HoldingsTab {...tabProps} />)).toMatchSnapshot()
  })

  it('closed positions', async () => {
    expect(await visibleText(<ClosedPositionsTab {...tabProps} />)).toMatchSnapshot()
  })

  it('dividends', async () => {
    expect(await visibleText(<DividendsTab {...tabProps} />)).toMatchSnapshot()
  })

  it('bank and brokerage transactions in one list', async () => {
    const { rows } = await fetchUnifiedRows(defaultFilters)
    expect(
      rows.map((r) => [r.date, r.source, r.type, r.description, r.amount, r.currency].join(' | '))
    ).toMatchSnapshot()
  })

  it('text export', async () => {
    const { filename, text } = await createPortfolioExport(db, new Date('2026-06-30T12:00:00.000Z'))
    expect(filename).toBe('lokfi-portfolio-2026-06-30.txt')
    expect(text).toMatchSnapshot()
  })
})
