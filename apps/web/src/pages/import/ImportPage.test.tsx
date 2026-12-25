import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { FileParseResult } from './FileStatusList'
import { ImportPage } from './ImportPage'

vi.mock('../../lib/db/db', () => ({
  db: {
    customParsers: { toArray: async () => [] },
    transactions: { where: () => ({ anyOf: () => ({ count: async () => 0 }) }) },
  },
}))

vi.mock('../../lib/db/StorageManager', () => ({ StorageManager: { initPersistence: vi.fn() } }))

vi.mock('./FileStatusList', () => ({
  FileStatusList: ({ items }: { items: FileParseResult[] }) => items.map((item) => item.parserLabel).join(', '),
}))

const parsePdf = vi.hoisted(() => vi.fn())
vi.mock('../../lib/workers/usePdfWorker', () => ({
  usePdfWorker: () => ({ parsePdf }),
}))

it.each([
  [
    'OCBC Debit PDF',
    `OCBC Bank
360 ACCOUNT 1 APR 2026 TO 30 APR 2026
Account No. 123456789012
Date Date Description Cheque Withdrawal Deposit Balance
BALANCE B/F 100.00
07 APR 07 APR SAMPLE MARKET 25.00 75.00
BALANCE C/F 75.00
Total Withdrawals/Deposits 25.00 0.00`,
  ],
  [
    'Citibank Credit PDF',
    `Citibank Singapore Ltd
Statement Date January 08, 2026
CITI REWARDS MASTERCARD 0000 0000 0000 1234 Payment Due Date: February 02, 2026
DATE DESCRIPTION AMOUNT (SGD)
TRANSACTIONS FOR CITI REWARDS MASTERCARD
07 JAN OCBC SAMPLE MARKET 25.00
GRAND TOTAL`,
  ],
  [
    'Amex Credit PDF',
    `americanexpress.com/sg
Statement of Account
Prepared for Membership Number Date
TEST USER XXXX-XXXXXX-12345 02.01.2026
0.00 - 0.00 + 25.00 = 25.00 25.00
Details Foreign Spending Amount S$
07.12.25 OCBC SAMPLE MARKET 25.00`,
  ],
  [
    'OCBC Credit PDF',
    `OCBC Bank
STATEMENT DATE PAYMENT DUE DATE
01-01-2026 24-01-2026
TRANSACTION DATE DESCRIPTION AMOUNT (SGD)
OCBC 90°N CARD
TEST USER 0000-0000-0000-1234
LAST MONTH'S BALANCE 0.00
07/12 SAMPLE MARKET 25.00
TOTAL AMOUNT DUE 25.00`,
  ],
])('auto-detects %s when the statement mentions OCBC', async (label, text) => {
  parsePdf.mockResolvedValueOnce(text)
  const file = new File([''], 'statement.pdf', { type: 'application/pdf' })
  file.arrayBuffer = async () => new ArrayBuffer(0)
  render(<ImportPage />)

  fireEvent.change(screen.getByLabelText('Upload CSV or PDF files'), { target: { files: [file] } })

  expect(await screen.findByText(label)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Import All' })).toBeEnabled()
})
