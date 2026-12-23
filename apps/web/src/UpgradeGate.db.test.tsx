import 'fake-indexeddb/auto'
import { fireEvent, render, screen } from '@testing-library/react'
import Dexie from 'dexie'
import { beforeEach, expect, it, vi } from 'vitest'
import { UpgradeGate } from './UpgradeGate'
import { StorageManager } from './lib/db/StorageManager'
import { db } from './lib/db/db'
import * as download from './lib/downloadJson'

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.spyOn(StorageManager, 'recordExportEvent').mockResolvedValue()
  await db.delete()
  const old = new Dexie('lokfi')
  old.version(11).stores({
    transactions: 'id',
    rules: 'id',
    categories: 'id',
    customParsers: 'id',
    budgets: 'id',
    settings: 'key',
  })
  await old.open()
  await old.table('transactions').add({ id: 'bank-1' })
  old.close()
})

it('downloads the backup and then opens the app', async () => {
  const downloadJson = vi.spyOn(download, 'downloadJson').mockImplementation(() => {})
  render(<UpgradeGate>the app</UpgradeGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Download backup and continue' }))

  expect(await screen.findByText('the app')).toBeInTheDocument()
  expect(downloadJson.mock.calls[0][0]).toMatchObject({ version: 1, transactions: [{ id: 'bank-1' }] })
})

it('does not open the app when the backup fails', async () => {
  vi.spyOn(download, 'downloadJson').mockImplementation(() => {
    throw new Error('disk full')
  })
  render(<UpgradeGate>the app</UpgradeGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Download backup and continue' }))
  expect(await screen.findByText('disk full')).toBeInTheDocument()
  expect(screen.queryByText('the app')).not.toBeInTheDocument()
})

it('lets the user continue without a backup', async () => {
  render(<UpgradeGate>the app</UpgradeGate>)
  fireEvent.click(await screen.findByRole('button', { name: 'Continue without backup' }))
  expect(await screen.findByText('the app')).toBeInTheDocument()
})
