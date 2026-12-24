/**
 * What makes two broker records describe the same content, apart from their ID.
 * Equal keys do not prove that two records are the same entry: see `reconcileRows`.
 */
import type { BrokerageFundDetail, BrokerageTransaction } from '@lokfi/brokerage-core'

export const transactionKey = (t: BrokerageTransaction) =>
  [t.source, t.symbol, t.secType ?? 'STK', t.action, t.quantity, t.price, t.executedAt].join('|')

export const fundDetailKey = (fd: BrokerageFundDetail) =>
  [fd.source, fd.symbol ?? '', fd.businessDate, fd.amount, fd.currency, fd.rawType].join('|')
